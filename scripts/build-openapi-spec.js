'use strict';

/**
 * Extracts the OpenAPI spec from the backend sources into a JSON file.
 *
 * Consumed by scripts/generate-api-client.sh: the generation envelope pins
 * API_URL/KEYCLOAK_URL/KEYCLOAK_REALM under env -i (the determinism
 * mechanism that keeps the committed Dart artifacts byte-identical across
 * regenerations) and invokes this module with the spec output path as argv.
 * The pinned placeholder values land in the committed artifacts' cosmetics
 * (ApiClient's basePath default, README server/OAuth URLs); the endpoint
 * paths are env-independent, and the app overrides basePath at runtime.
 *
 * The swagger tooling resolves through the backend package (swagger-jsdoc is
 * a backend production dependency; the CI drift gate installs it at the
 * repository root, which the same resolution reaches by walking up), so the
 * module works from any working directory and with either install shape.
 * POSIX only (Linux/macOS), like the generation shell script — the module
 * is untested elsewhere.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');

const BACKEND_DIR = path.resolve(__dirname, '..', 'components', 'gov-chat-backend');
// #1939: okf-server's annotated citizen routes join the glob — the mobile
// client's Dart models for the OKF surface generate from the SAME spec, so
// the drift gate pins them like every backend contract. swagger-jsdoc reads
// annotation text only; it never executes the routes file.
const OKF_ROUTES_FILE = path.resolve(
  __dirname,
  '..',
  'components',
  'okf-server',
  'src',
  'host',
  'http',
  'routers',
  'okf-routes.js'
);

function buildSpec() {
  const backendRequire = createRequire(path.join(BACKEND_DIR, 'package.json'));
  const swaggerJsdoc = backendRequire('swagger-jsdoc');
  const spec = swaggerJsdoc({
    definition: backendRequire('./src/host/http/swagger/definition'),
    apis: [path.join(BACKEND_DIR, 'src', 'host', 'http', 'routers', '*.js'), OKF_ROUTES_FILE]
  });
  // Sanity checks: a broken apis glob yields a spec with zero paths, and a
  // pin assignment dropped from the env -i line shows up as an 'undefined'
  // interpolation. The envelope's URL construction is asserted by the
  // backend suite, not re-encoded here.
  assert.ok(
    Object.keys(spec.paths ?? {}).length > 0,
    'the generated spec has no paths — the apis glob matched nothing.'
  );
  assert.ok(
    (spec.servers ?? []).some((s) => s?.url === process.env.API_URL),
    'no server entry carries the API_URL pin value — either a pin assignment' +
      ' is missing from the env -i line in scripts/generate-api-client.sh, or' +
      ' swagger-definition.js no longer serves the pin verbatim (it normalizes' +
      ' or rejects non-absolute http(s) values, or changed how it builds the' +
      ' servers list).'
  );
  const flow = spec.components?.securitySchemes?.KeycloakOAuth2?.flows?.authorizationCode;
  // swagger-definition.js builds the flow URLs from KEYCLOAK_PUBLIC_URL when
  // it is usable, and from KEYCLOAK_URL otherwise (#1889). Two properties must
  // hold for the committed Dart artifacts (which embed these URLs):
  //   - the served URL is CONCRETE and ABSOLUTE — the 'undefined' clause
  //     catches a dropped KEYCLOAK_REALM pin (and a dropped base, whose
  //     served URL keeps the 'undefined' shape), but it cannot see a
  //     resolver that serves a same-origin RELATIVE URL;
  //   - it derives from the resolved base, so the artifacts stay pinned.
  // The expected base comes from the SAME resolver the runtime spec uses
  // (components/gov-chat-backend/src/host/http/swagger/oauth2-base.js): a duplicated
  // predicate here drifted from it and aborted the generation on URLs the
  // runtime had legitimately produced. The absolute-URL test is that
  // module's too — the runtime accepts on WHATWG grounds (scheme case
  // insensitive), and a regex here disagreed on it.
  const { resolveOAuth2BaseUrl, isAbsoluteHttpUrl } = backendRequire('./src/host/http/swagger/oauth2-base');
  const expectedBase = resolveOAuth2BaseUrl(process.env);
  // Two distinct causes, two distinct messages: no usable base (the env -i
  // envelope lost an assignment, or the pin is empty / not an absolute
  // http(s) URL) and a malformed served URL (the spec no longer builds the
  // flow URLs the way the resolver does). One message for both sent the
  // operator to the wrong place.
  assert.ok(
    typeof expectedBase === 'string',
    'the flow URLs have no usable base — the KEYCLOAK_URL pin is missing from' +
      ' the env -i line in scripts/generate-api-client.sh, or it is empty / not' +
      ' an absolute http(s) URL, so the served URLs cannot be a concrete URL' +
      ' derived from it.'
  );
  for (const [label, url] of [
    ['authorizationUrl', flow?.authorizationUrl],
    ['tokenUrl', flow?.tokenUrl]
  ]) {
    assert.ok(
      typeof url === 'string' &&
        !url.includes('undefined') &&
        isAbsoluteHttpUrl(url) &&
        url.startsWith(expectedBase + '/realms/'),
      label +
        ' is not a concrete URL (absolute, derived from the resolved base) —' +
        ' the KEYCLOAK_REALM pin is missing from the env -i line in' +
        ' scripts/generate-api-client.sh, or swagger-definition.js no longer' +
        ' builds the flow URLs from KEYCLOAK_PUBLIC_URL/KEYCLOAK_URL.'
    );
  }
  return spec;
}

module.exports = { buildSpec };

if (require.main === module) {
  const output = process.argv[2];
  if (!output) {
    console.error(
      'usage: API_URL=<url> KEYCLOAK_URL=<url> KEYCLOAK_REALM=<realm> \\\n' +
        '  node scripts/build-openapi-spec.js <spec-output-path>\n' +
        '(the three pins are required; see the env -i envelope in' +
        ' scripts/generate-api-client.sh; POSIX only)'
    );
    process.exit(1);
  }
  const spec = buildSpec();
  fs.writeFileSync(output, JSON.stringify(spec, null, 2));
  console.log('Generated ' + Object.keys(spec.paths).length + ' endpoints');
}
