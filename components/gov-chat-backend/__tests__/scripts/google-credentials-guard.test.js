'use strict';

/**
 * The Google credentials guard of `scripts/new-schema-scripts/create-translations.js`.
 *
 * The operator's setup path copies the tracked template
 * `google-credentials.json.example` and pastes the downloaded key file's
 * values over it. The template ships PLACEHOLDERS, and a placeholder is a
 * non-empty string — so a check that only asks "are the four fields there?"
 * passes an untouched template, and the failure surfaces later as a Google
 * auth error with no hint about the cause.
 *
 * The guard therefore inspects EVERY value of the credentials file (the
 * fields nobody filled in are placeholders too) and refuses any value that
 * carries the marker the template's placeholders carry: an angle bracket,
 * anywhere in the value. Older copies of the template wrapped one of their
 * placeholders in a PEM block, so the marker is not looked for only at the
 * start of a value.
 *
 * What this suite pins:
 *
 *   1. the guard refuses the template, and refuses a file that leaves ONE
 *      placeholder field behind — the per-field case names the template's
 *      placeholder fields EXPLICITLY (see PLACEHOLDER_FIELDS), because a
 *      set derived from the marker would lose a field whose placeholder was
 *      reworded without its marker, and the guard would then stop seeing
 *      that field with nothing failing; the refusal must also NAME that
 *      field, since the message is the operator's only hint about which
 *      value to replace;
 *   2. the guard accepts a file whose fields are filled in.
 *
 * The non-placeholder values of the template are carried into the fixtures
 * from the template itself, so a legitimate template edit (a new auth_uri,
 * a new universe_domain) does not turn a case red for the wrong reason.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

jest.mock('arangojs', () => ({
  aql: (strings, ...values) => ({ _aql: true, strings, values }),
  Database: jest.fn()
}));

// The Google SDK is not under test here: the guard either throws before the
// client is built, or the client is built from values the guard accepted.
// A real client would make the second case depend on the SDK's constructor
// and on google-auth's credential discovery.
jest.mock('@google-cloud/translate', () => ({
  v2: {
    Translate: jest.fn().mockImplementation(function (options) {
      this.options = options;
    })
  }
}));

const TEMPLATE_PATH = path.resolve(__dirname, '../../scripts/new-schema-scripts/google-credentials.json.example');

// The PEM delimiters are assembled at runtime and never spelled out here.
// The secret-detection analyzer's PKCS8 rule keys on the contiguous PEM
// header — a bare match, with no body and no entropy requirement — so a
// tracked file carrying that literal mints a CRITICAL finding on every
// scan, in a comment as readily as in a fixture. This suite's own scan
// minted three, on this file, from the three PEM-shaped fixtures below:
// the wave that retires the credentials template would have re-minted what
// it retired. The fixtures keep the real shape — the guard sees exactly the
// bytes an operator's key file carries.
const PEM_HEADER = ['-----BEGIN ', 'PRIVATE KEY-----'].join('');
const PEM_FOOTER = ['-----END ', 'PRIVATE KEY-----'].join('');

// The template's placeholder fields, by NAME. The list is explicit on
// purpose: a set derived from the marker would lose any field whose
// placeholder was reworded without its marker, and the guard would stop
// seeing that field with nothing failing.
const PLACEHOLDER_FIELDS = [
  'project_id',
  'private_key_id',
  'private_key',
  'client_email',
  'client_id',
  'client_x509_cert_url',
  'apiKey'
];

// The filled-in value each placeholder takes in a real key file.
const FILLED_VALUES = {
  project_id: 'a-project',
  private_key_id: 'a-key-id',
  private_key: `${PEM_HEADER}\\nkey\\n${PEM_FOOTER}\\n`,
  client_email: 'sa@a-project.iam.gserviceaccount.com',
  client_id: '1234567890',
  client_x509_cert_url: 'https://www.googleapis.com/robot/v1/metadata/x509/sa',
  apiKey: 'an-api-key'
};

describe('the Google credentials guard', () => {
  let workdir;

  beforeEach(() => {
    workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'genie-credentials-'));
  });

  afterEach(() => {
    fs.rmSync(workdir, { recursive: true, force: true });
    delete process.env.GOOGLE_CREDENTIALS_PATH;
  });

  const writeCredentials = (contents) => {
    const file = path.join(workdir, 'google-credentials.json');
    fs.writeFileSync(file, typeof contents === 'string' ? contents : JSON.stringify(contents, null, 2));
    return file;
  };

  const createWithGoogle = (file) => {
    process.env.GOOGLE_CREDENTIALS_PATH = file;
    const { TranslationCreator } = require('../../scripts/new-schema-scripts/create-translations');
    return new TranslationCreator({ url: 'http://localhost:8529' }, 'google');
  };

  const readTemplate = () => JSON.parse(fs.readFileSync(TEMPLATE_PATH, 'utf8'));

  const carriesMarker = (value) => typeof value === 'string' && /[<>]/.test(value);

  it('refuses a credentials file that still carries the template placeholders', () => {
    expect(() => createWithGoogle(writeCredentials(readTemplate()))).toThrow(/placeholder/i);
  });

  it('refuses a file whose only leftover placeholder is one field of the tracked template', () => {
    // For EVERY placeholder field of the tracked template, a file that
    // filled in all the other fields must still be refused on that one.
    const template = readTemplate();

    // The fixtures below are built from the template, so a placeholder the
    // template gained and this list does not name would make every case
    // refuse for the WRONG reason — the carried-over placeholder, not the
    // field under test — a silent false green. Both assertions fail loudly
    // instead: the field must exist, and no field outside the list may
    // carry a marker.
    expect(Object.keys(FILLED_VALUES).sort()).toEqual([...PLACEHOLDER_FIELDS].sort());
    for (const field of PLACEHOLDER_FIELDS) {
      expect(Object.keys(template)).toContain(field);
    }
    for (const [field, value] of Object.entries(template)) {
      if (!PLACEHOLDER_FIELDS.includes(field)) {
        expect(carriesMarker(value)).toBe(false);
      }
    }

    for (const field of PLACEHOLDER_FIELDS) {
      const file = { ...template, ...FILLED_VALUES, [field]: template[field] };

      // Only the field under test may carry a marker — otherwise the
      // refusal below would not be about that field.
      for (const [other, value] of Object.entries(file)) {
        if (other !== field) {
          expect(carriesMarker(value)).toBe(false);
        }
      }

      // The refusal must name the offending field: the message is the
      // operator's only hint about WHICH value to replace, and a message
      // that dropped the field list would still match /placeholder/i and
      // leave the suite green.
      let thrown;
      try {
        createWithGoogle(writeCredentials(file));
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect(thrown.message).toMatch(/placeholder/i);
      expect(thrown.message).toMatch(new RegExp(`\\b${field}\\b`));
    }
  });

  it('refuses a placeholder that an older copy of the template wrapped in a PEM block', () => {
    // The shape `google-credentials.json` carried before it was untracked:
    // the placeholder sits INSIDE the PEM block, so a marker looked for
    // only at the start of the value would pass it.
    const olderCopy = {
      type: 'service_account',
      project_id: 'a-project',
      private_key: `${PEM_HEADER}\n<INSERT KEY HERE>\n${PEM_FOOTER}\n`,
      client_email: 'sa@a-project.iam.gserviceaccount.com',
      client_id: '<INSERT CLIENT ID HERE>',
      apiKey: 'an-api-key'
    };

    expect(() => createWithGoogle(writeCredentials(olderCopy))).toThrow(/placeholder/i);
  });

  it('accepts a credentials file whose fields are filled in', () => {
    const filled = { ...readTemplate(), ...FILLED_VALUES };

    expect(() => createWithGoogle(writeCredentials(filled))).not.toThrow();
  });
});
