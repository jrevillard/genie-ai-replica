'use strict';
// The shipped runtime-config sources table, written once (#3393): the
// directory literals, the shipped-file naming rule and the readdir+sort
// listing that every config test shares. A moved directory or a changed
// naming rule is one edit here, not one per suite — a stale second copy
// used to walk nothing and pass vacuously.
//
// Two platforms ship runtime configuration documents the build can see:
// the web serves its configs from public/config/, while the mobile app
// bundles its own under mobile/genie_ai_mobile/assets/config/ (the
// offline fallback of the tier ladder). The bundled mobile copy is a
// DATA-only document — it carries no schema block (#3394; the web loader
// already treats a schema-less config as legal, and the mobile never
// compiles one) — so its contract lives in the data-level walks below
// plus the mobile's own Dart gate, not in self-validation.

const fs = require('fs');
const path = require('path');

const WEB_CONFIG_DIR = path.join(__dirname, '..', '..', '..', 'public', 'config');
const MOBILE_CONFIG_DIR = path.join(
  __dirname,
  '..',
  '..',
  '..',
  '..',
  '..',
  'mobile',
  'genie_ai_mobile',
  'assets',
  'config'
);

// The shipped variant names: the base document plus every flavour file.
const SHIPPED_CONFIG_PATTERN = /^genie-ai-config.*\.json$/;

// One row per platform source. Look a source up by LABEL (webConfigSource):
// a row inserted at 0 or a reorder must not silently walk the wrong
// platform's files.
const CONFIG_SOURCES = [
  { label: 'web (public/config)', dir: WEB_CONFIG_DIR },
  { label: 'mobile (assets/config)', dir: MOBILE_CONFIG_DIR }
];

// The shipped variant names of one source directory, in stable order.
const shippedConfigFiles = (dir) =>
  fs
    .readdirSync(dir)
    .filter((name) => SHIPPED_CONFIG_PATTERN.test(name))
    .sort();

const webConfigSource = () => CONFIG_SOURCES.find((source) => source.label.startsWith('web'));

const mobileConfigSource = () => CONFIG_SOURCES.find((source) => source.label.startsWith('mobile'));

module.exports = {
  WEB_CONFIG_DIR,
  CONFIG_SOURCES,
  shippedConfigFiles,
  webConfigSource,
  mobileConfigSource
};
