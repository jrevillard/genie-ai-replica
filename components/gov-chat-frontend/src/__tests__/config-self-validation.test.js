// Every runtime config must satisfy the schema it declares.
//
// The config file is both the instance and its own schema: the loader in
// src/config-loader.js validates the document against the schema the same
// document carries, and refuses to boot the app when they disagree. Nothing
// in the pipeline checked that agreement before the app met it — the
// consistency of a config file was discovered by the browser of whoever
// deployed it, as a white page.
//
// A config whose data no longer matches its schema is exactly how that
// happened in production: the file carried the schema of one shape and the
// data of another, the loader rejected it, and the deploy reported success.
// This test makes that disagreement fail the build instead.
//
// WEB SOURCE ONLY. The mobile app's bundled copy is a DATA-only document
// (its schema block was stripped, #3394 — the mobile never compiles one,
// and the loader treats a schema-less config as legal), so there is no
// self-agreement to assert on it: its contract is the id/shape gate the
// quickhelp contract test walks it through, plus the mobile's own Dart
// gate and contract test. It was a dialect fork of the web schema before
// that — every web schema change owed it a hand-port.

const fs = require('fs');
const path = require('path');
const Ajv = require('ajv');

const { WEB_CONFIG_DIR: CONFIG_DIR, shippedConfigFiles } = require('./helpers/configSources');

const files = shippedConfigFiles(CONFIG_DIR);

const configs = files.map((name) => ({ name, path: path.join(CONFIG_DIR, name) }));

describe('runtime config self-validation', () => {
  it('discovers every runtime config on disk', () => {
    // The test is only worth anything if it walks all of them — a config
    // added later must be validated too.
    expect(files.length).toBeGreaterThanOrEqual(7);
  });

  it.each(configs)('$name satisfies the schema it declares', ({ path }) => {
    const doc = JSON.parse(fs.readFileSync(path, 'utf8'));

    // The document must DECLARE a schema before its self-agreement can be
    // asserted: Ajv compiles a data-only document into a trivially-true
    // schema, so a stripped or emptied `properties` block would pass the
    // walk below vacuously — the gate gone silent, not gone green (truth
    // on `properties: {}`). The section named is the one every shipped
    // file carries; a schema-less config is legal to the LOADER (a legacy
    // config, not a violation), but not to the files that ship: they are
    // the reference documents the flavour copies derive from.
    expect(doc.properties.app).toBeTruthy();

    let validate;
    expect(() => {
      validate = new Ajv({ allErrors: true, strict: false }).compile(doc);
    }).not.toThrow();

    const valid = validate(doc);
    const details = (validate.errors || [])
      .map((issue) => `  ${issue.instancePath || '<root>'} ${issue.message}`)
      .join('\n');

    // The error list is the message: an empty one is the pass, and a
    // non-empty one names every path the loader would reject at boot.
    expect(details).toBe('');
    expect(valid).toBe(true);
  });
});
