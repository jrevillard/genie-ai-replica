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

const fs = require('fs');
const path = require('path');
const Ajv = require('ajv');

const CONFIG_DIR = path.join(__dirname, '..', '..', 'public', 'config');

// The mobile app bundles its own dialect of the document under
// assets/config/ — on the mobile the schema block is inert metadata the
// app never compiles (#3386), but it is a shipped runtime configuration
// all the same and is bound by the same agreement: it must satisfy the
// schema it declares. The quickhelp contract test deliberately does not
// check that agreement (it pins the id contract instead), so this file
// is where the document's self-consistency is enforced.
const MOBILE_CONFIG_PATH = path.join(
  __dirname,
  '..',
  '..',
  '..',
  '..',
  'mobile',
  'genie_ai_mobile',
  'assets',
  'config',
  'genie-ai-config.json'
);

const files = fs
  .readdirSync(CONFIG_DIR)
  .filter((name) => /^genie-ai-config.*\.json$/.test(name))
  .sort();

const configs = files
  .map((name) => ({ name, path: path.join(CONFIG_DIR, name) }))
  .concat([{ name: 'genie-ai-config.json (mobile bundled copy)', path: MOBILE_CONFIG_PATH }]);

describe('runtime config self-validation', () => {
  it('discovers every runtime config on disk', () => {
    // The test is only worth anything if it walks all of them — a config
    // added later must be validated too.
    expect(files.length).toBeGreaterThanOrEqual(7);
  });

  it('finds the mobile bundled copy', () => {
    // A moved or renamed mobile file must fail as a named assertion,
    // not as a raw ENOENT stack inside the walk below.
    expect(fs.existsSync(MOBILE_CONFIG_PATH)).toBe(true);
  });

  it.each(configs)('$name satisfies the schema it declares', ({ path }) => {
    const doc = JSON.parse(fs.readFileSync(path, 'utf8'));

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
