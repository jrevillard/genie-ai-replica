// The Quick Help button contract (#1238), checked against every shipped
// configuration file on BOTH platforms.
//
// The id is the button's ONLY identity — the tag a saved conversation
// carries and the key the restore reads — so every button must carry a
// non-blank string id, and no two buttons may share one. The loader
// (src/config-loader.js, validateQuickHelpButtons) enforces the contract
// at runtime; this test calls that SAME exported validator on the files
// that ship, so a config that would be refused at boot fails the build
// instead — and the two gates can never drift apart, because they are
// one copy of the rules.
//
// Both sources are walked on purpose: the web serves its configs from
// public/config/ while the mobile app bundles its own under
// mobile/genie_ai_mobile/assets/config/ — one source drifting past the
// contract would ship a deployment the other platform refuses.

const fs = require('fs');
const path = require('path');

const { validateConfig, validateQuickHelpButtons } = require('../config-loader');
const { CONFIG_SOURCES, mobileConfigSource, shippedConfigFiles, webConfigSource } = require('./helpers/configSources');

const SOURCES = CONFIG_SOURCES;

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

// The shipped variant names of one platform source, in stable order —
// the listing rule written once (glob, sort), read by every test below.
const shippedFiles = (source) => shippedConfigFiles(source.dir);

// The quickHelp buttons of one served document — the walk both placement
// tests share.
const buttonsOf = (cfg) => cfg?.features?.chat?.quickHelp?.buttons || [];

// The buttons' schema block of one served document — the descent both
// schema tests share.
const buttonsItemsOf = (cfg) =>
  cfg?.properties?.features?.properties?.chat?.properties?.quickHelp?.properties?.buttons?.items;

// The WEB source, by LABEL: a source inserted at 0 or a reorder must
// not silently walk the wrong platform's files. Truthiness asserted at
// the call site.
const webSource = () => webConfigSource();

const assertFileHonoursContract = (dir, name) => {
  try {
    validateQuickHelpButtons(readJson(path.join(dir, name)));
  } catch (error) {
    // Re-label the runtime message with the offending FILE — the runtime
    // always reads /config/genie-ai-config.json, the build walks every
    // shipped variant.
    throw new Error(`${name}: ${error.message}`, { cause: error });
  }
};

describe('Quick Help button contract across every shipped configuration', () => {
  it('walks both platform sources', () => {
    // The twin check is the point: a source that contributes no files
    // makes the whole test vacuous, and a vacuous pass reads as OK.
    for (const source of SOURCES) {
      const files = fs.existsSync(source.dir) ? shippedConfigFiles(source.dir) : [];
      expect(files.length).toBeGreaterThanOrEqual(1);
    }
  });

  it.each(SOURCES.map((source) => [source.label, source]))(
    '%s: every button carries a unique non-blank string id',
    (_label, source) => {
      for (const name of shippedFiles(source)) {
        assertFileHonoursContract(source.dir, name);
      }
    }
  );

  // The placement vocabulary, on both platforms: the field a button
  // declares decides WHERE it renders — a tile in the welcome grid or
  // the composer entry that replaces the Just Chat action. Both readers
  // compare STRICTLY (`placement === 'composer'`): a misspelled or
  // non-string value silently renders a tile on the web and DROPS the
  // card on mobile (a composer-placed entry has no mobile grid surface),
  // with no error anywhere — so the shipped files may only carry the two
  // declared values. A placement a deployment never declared (the field
  // is optional; absence is the tile default) asserts nothing here.
  const PLACEMENT_VALUES = ['tile', 'composer'];

  it.each(SOURCES.map((source) => [source.label, source]))(
    '%s: every declared placement is a declared vocabulary value',
    (_label, source) => {
      // One assertion for the whole source: the failure names every
      // offending button. A value outside the vocabulary silently renders
      // a tile on the web and vanishes from the mobile grid, with no
      // error anywhere — the readers compare strictly.
      const offenders = [];
      for (const name of shippedFiles(source)) {
        for (const button of buttonsOf(readJson(path.join(source.dir, name)))) {
          if (button.placement === undefined) continue;
          if (!PLACEMENT_VALUES.includes(button.placement)) {
            offenders.push(`${name}:${button.id} = ${JSON.stringify(button.placement)}`);
          }
        }
      }
      expect(offenders).toEqual([]);
    }
  );

  // The MOBILE bundled copy declares no schema (#3394), so the action
  // structure the stripped schema block used to require is re-established
  // here at data level: an `action` a button declares must carry BOTH
  // prompts. A half-declared action passes the id and placement gates and
  // renders a card — and on device the tap degrades silently: both
  // readers guard on the resolved strings (the overlay closes or the
  // scope installs, no send fires), so the failure is a dead button with
  // no error anywhere. On the mobile source only: the web files are
  // schema-gated at boot by the loader, and a structural pin over both
  // sources would duplicate that verdict on the web.
  it('mobile: every declared action carries both prompts', () => {
    // By LABEL, not by index: a source inserted at 0 or a reorder must
    // not silently walk the wrong platform's files.
    const source = mobileConfigSource();
    expect(source).toBeTruthy();

    const offenders = [];
    for (const name of shippedFiles(source)) {
      for (const button of buttonsOf(readJson(path.join(source.dir, name)))) {
        if (!button.action) continue;
        if (button.action.visibleText === undefined || button.action.hiddenPrompt === undefined) {
          offenders.push(`${name}:${button.id} = ${JSON.stringify(Object.keys(button.action))}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  // The web's composer entry: the shipped web configurations point the
  // just-chat button at the composer, and the served document's own
  // schema declares the field with the two-value enum — without the
  // schema clause a config carrying the field would fail the frontend's
  // Ajv validation at boot. (The mobile files deliberately declare NO
  // placement on just-chat: a composer-placed entry has no mobile grid
  // surface, so the mobile Just Chat entry stays a tile.)
  it('web: the just-chat entry is the composer, and the schema declares the placement enum', () => {
    // By LABEL, not by index: a source inserted at 0 or a reorder must
    // not silently walk the wrong platform's files.
    const source = webSource();
    expect(source).toBeTruthy();

    // One assertion per clause across the whole source, with the
    // offending file named in the collected values: the web composer is
    // the just-chat entry, and a config carrying a placement field
    // without the schema's two-value enum fails the frontend's Ajv
    // validation at boot.
    const missingEntry = [];
    const wrongPlacement = [];
    const missingSchema = [];
    const schemaWithoutEnum = [];

    for (const name of shippedFiles(source)) {
      const cfg = readJson(path.join(source.dir, name));
      const justChat = buttonsOf(cfg).find((b) => b.id === 'just-chat');
      if (!justChat) {
        missingEntry.push(name);
        continue;
      }
      if (justChat.placement !== 'composer') {
        wrongPlacement.push(`${name} = ${JSON.stringify(justChat.placement)}`);
      }

      const placementSchema = buttonsItemsOf(cfg)?.properties?.placement;
      if (!placementSchema) {
        missingSchema.push(name);
      } else if (
        !Array.isArray(placementSchema.enum) ||
        // EXACTLY the two declared values: a one-value enum would
        // Ajv-reject a document that uses the other one at boot, and a
        // superset value would pass validation while both readers render
        // it as a plain tile (they compare strictly).
        placementSchema.enum.length !== PLACEMENT_VALUES.length ||
        !PLACEMENT_VALUES.every((v) => placementSchema.enum.includes(v))
      ) {
        schemaWithoutEnum.push(`${name} = ${JSON.stringify(placementSchema.enum)}`);
      }
    }

    expect(missingEntry).toEqual([]);
    expect(wrongPlacement).toEqual([]);
    expect(missingSchema).toEqual([]);
    expect(schemaWithoutEnum).toEqual([]);
  });

  // The title contract (#3384), ONE test at the strongest boundary —
  // the web loader compiling the document against its own schema. A
  // schema-carrying configuration with a valid id and a missing title
  // used to be refused at boot by the document's own schema (`title` in
  // the buttons' `required`) while the runtime gate renders a per-card
  // broken card with its caption — the module's own rule — and the
  // mobile (which parses ungated) degrades the same way. The schema no
  // longer requires `title`: a title-less button boots and renders
  // broken, on both platforms. On the WEB source only: those are the
  // files the web's loader fetches and compiles. The mobile bundled
  // copy carries no schema block at all (#3394 — the mobile never
  // compiles one), so a structural pin over both sources would
  // duplicate this verdict on the web and guard nothing on the mobile.
  it('web: a title-less button still validates — the runtime gate owns the failure', () => {
    const source = webSource();
    expect(source).toBeTruthy();
    for (const name of shippedFiles(source)) {
      const cfg = readJson(path.join(source.dir, name));
      const buttons = buttonsOf(cfg);
      expect(buttons.length).toBeGreaterThanOrEqual(1);
      for (const button of buttons) delete button.title;
      expect(() => validateConfig(cfg)).not.toThrow();
      // The id contract is untouched by the title relaxation.
      expect(() => validateQuickHelpButtons(cfg)).not.toThrow();
    }
  });
});
