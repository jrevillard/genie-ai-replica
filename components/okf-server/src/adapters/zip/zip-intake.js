'use strict';

// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The zip intake adapter (MR 4m of the hexagonal carry-over, #2711) —
// adm-zip moved behind one parse boundary: parse the bundle zip, hand
// the entries to the domain as { entryName, isDirectory, getData } (the
// text stays LAZY per entry — the decompressed-size cap reads it in zip
// order and refuses mid-loop). RAW parse errors RETHROW: the duplicate-
// entry ambiguity signal rides the parser rejection, and mapping it onto
// the IngestError vocabulary is the DOMAIN's decision (the legacy
// L312-332 shape).

const AdmZip = require('adm-zip');

<<<<<<< HEAD
// The duplicate-entry ambiguity signal is THIS layer's fact (it owns
// adm-zip): extract it once, structurally, so the domain maps the D-V3
// contract without scraping the parser's wording. The parser may throw a
// bare array of errors — the message extraction accepts both shapes. Both
// throw sites use it: adm-zip rejects duplicate entry names at construction
// AND at getEntries (the central-directory scan).
function throwWithDupNames(err) {
  const msg = Array.isArray(err) ? err.map((e) => e && e.message).join('; ') : err && err.message;
  err.dupNames = (String(msg).match(/Duplicate entry name "([^"]+)"/g) || []).map((s) =>
    s.replace(/Duplicate entry name "|"/g, '')
  );
  throw err;
}

=======
>>>>>>> origin/main
function createZipIntake() {
  function parseZipEntries(zipBase64) {
    let zip;
    try {
      zip = new AdmZip(Buffer.from(String(zipBase64), 'base64'));
    } catch (err) {
<<<<<<< HEAD
      throwWithDupNames(err);
=======
      // The duplicate-entry ambiguity signal is THIS layer's fact (it owns
      // adm-zip): extract it once, structurally, so the domain maps the D-V3
      // contract without scraping the parser's wording. The parser may throw
      // a bare array of errors — the message extraction accepts both shapes.
      const msg = Array.isArray(err) ? err.map((e) => e && e.message).join('; ') : err && err.message;
      err.dupNames = (String(msg).match(/Duplicate entry name "([^"]+)"/g) || []).map((s) =>
        s.replace(/Duplicate entry name "|"/g, '')
      );
      throw err;
>>>>>>> origin/main
    }
    let entries;
    try {
      entries = zip.getEntries();
    } catch (err) {
<<<<<<< HEAD
      throwWithDupNames(err);
=======
      // adm-zip rejects duplicate entry names AT getEntries (the central-
      // directory scan), not at construction — the same extraction applies.
      const msg = Array.isArray(err) ? err.map((e) => e && e.message).join('; ') : err && err.message;
      err.dupNames = (String(msg).match(/Duplicate entry name "([^"]+)"/g) || []).map((s) =>
        s.replace(/Duplicate entry name "|"/g, '')
      );
      throw err;
>>>>>>> origin/main
    }
    return entries.map((e) => ({
      entryName: e.entryName,
      isDirectory: e.isDirectory,
      getData: () => e.getData().toString('utf8')
    }));
  }
  return { parseZipEntries };
}

module.exports = { createZipIntake };
