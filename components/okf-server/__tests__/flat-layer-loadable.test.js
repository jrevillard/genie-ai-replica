// #3072 review fix: the restored PRD flat layer (services/ + controllers/)
// carried requires into paths dissolved on main (../lib/*, ../validators/*,
// ../config) and into PRD-only siblings that never existed. Nothing live
// loads these files, so the whole suite stayed green over MODULE_NOT_FOUND
// landmines — this gate fails the moment a require in the flat layer stops
// resolving (mutation check: revert any repoint in this fix and it goes red).
test('every flat-layer file resolves its requires', () => {
  const fs = require('fs');
  const path = require('path');
  const files = [
    // an absent flat-layer directory contributes nothing: the legacy areas
    // dissolve file-by-file (#3140), and controllers/ is gone entirely.
    ...['services', 'controllers'].flatMap((dir) =>
      fs.existsSync(path.join(__dirname, '../' + dir))
        ? fs
            .readdirSync(path.join(__dirname, '../' + dir))
            .filter((f) => f.endsWith('.js'))
            .map((f) => '../' + dir + '/' + f)
        : []
    )
  ];
  const broken = [];
  for (const f of files) {
    try {
      require(f);
    } catch (e) {
      broken.push(f + ' :: ' + e.message.split('\n')[0]);
    }
  }
  expect(broken).toEqual([]);
});

// Resolution alone is not the contract: the INSTANCE-valued seams bind
// through lazy accessors to the composed instances — assert the member
// surface each flat file consumes, so a shape drift (a factory bound where
// an instance is used) fails here instead of at a dead file's first call.
test('the instance-valued seams expose the members the flat layer consumes', () => {
  const composition = require('../src/host/composition');
  expect(typeof composition.ragasAttributionService.norm).toBe('function');
  expect(typeof composition.ragasAttributionService.collectEvidence).toBe('function');
  expect(typeof composition.routeKnobs.routeKnobs).toBe('function');
  expect(typeof composition.routeKnobs.routeParity).toBe('function');
  expect(typeof composition.pairingService.pair).toBe('function');
  expect(typeof composition.splitOperation.splitConcept).toBe('function');
  expect(typeof composition.splitOperation.previewConceptSplit).toBe('function');
  expect(typeof composition.evaluationContextController.requireSuperadminGate).toBe('function');
});
