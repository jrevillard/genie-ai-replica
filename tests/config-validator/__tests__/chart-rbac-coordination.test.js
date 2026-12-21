// #3073 — the chart's RBAC/CRD coordination contract, statically.
//
// The dep-check Role (templates/rbac/dep-check-rbac.yaml) grants the
// resources the pre-install/pre-upgrade arango-bootstrap hook applies.
// The hook's objects carry `kind: ArangoDeployment`; the kube-arangodb
// CRD's plural for that kind is `arangodeployments` — and chart 0.2.272
// shipped `arangodbdeployments` in the Role, so every upgrade from
// ≤0.2.271 failed the hook with 'cannot get resource "arangodeployments"'
// and the install looped forever (#3073, #2461 venue evidence). A
// rendered-manifest check would catch this only with a cluster; this
// gate catches it statically, at the coordination seam both files share:
// the Role's database.arangodb.com resources must derive from the kinds
// the hook manifest actually applies (kind lowercased + the CRD plural's
// sub-resource spellings).
const fs = require('fs');
const path = require('path');

const CHART = path.join(__dirname, '..', '..', '..', 'charts', 'genieai-umbrella');

function read(...parts) {
  return fs.readFileSync(path.join(CHART, ...parts), 'utf8');
}

describe('dep-check RBAC grants what the arango-bootstrap hook applies (#3073)', () => {
  const role = read('templates', 'rbac', 'dep-check-rbac.yaml');
  const manifestTpl = read('templates', '_lib', '_arango-deployment-manifest.tpl');

  test('the hook manifest applies kind ArangoDeployment (the seam this gate pins)', () => {
    expect(manifestTpl).toMatch(/^kind: ArangoDeployment$/m);
  });

  test('the dep-check Role grants the CRD plural, not a misspelling of it', () => {
    // The Role's arangodb-group rule lines.
    const ruleBlocks = role.match(/apiGroups: \["database\.arangodb\.com"\][\s\S]*?verbs: \[[^\]]*\]/g) || [];
    expect(ruleBlocks.length).toBeGreaterThan(0);
    for (const block of ruleBlocks) {
      const resourcesLine = block.match(/resources: \[([^\]]*)\]/);
      expect(resourcesLine).toBeTruthy();
      const resources = [...resourcesLine[1].matchAll(/"([a-z/]+)"/g)].map((m) => m[1]);
      expect(resources.length).toBeGreaterThan(0);
      for (const r of resources) {
        const base = r.split('/')[0];
        // The kube-arangodb CRD plural for ArangoDeployment. If a new
        // resource name ever appears here, it must be the CRD's real
        // plural — extend this allowlist from the CRD, never by ear.
        expect(['arangodeployments']).toContain(base);
      }
    }
  });

  test('no misspelled arango resource survives anywhere in the chart', () => {
    const templates = path.join(CHART, 'templates');
    const offenders = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ya?ml|tpl)$/.test(entry.name)) {
          const text = fs.readFileSync(full, 'utf8');
          if (/arangodbdeployments/.test(text)) offenders.push(path.relative(CHART, full));
        }
      }
    };
    walk(templates);
    expect(offenders).toEqual([]);
  });
});
