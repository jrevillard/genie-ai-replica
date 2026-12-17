const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const { extractCiShellBlocks } = require('../validators/extract-ci-shell');
const { withTree } = require('../validators/temp-tree');

const ROOT = path.resolve(__dirname, '../../..');
const CI_FILE = path.join(ROOT, '.gitlab-ci.yml');
const KIND_SOURCE = 'components/agent-service/agent/kernel_contracts.py';

// The chart:lint tool-catalog pin reads the loader's kind vocabulary from
// the definition itself (agent/kernel_contracts.py: ToolKind) instead of
// keeping a hand copy: a copy that can drift lets the pin stay green while a
// kind removed from ToolKind makes the loader refuse the catalog WHOLE (every
// run 503s) — exactly the defect the pin exists to catch (#2731). These tests
// run the EXACT block the CI job runs, in a fixture tree, so the wiring is
// proven rather than assumed.

// Can this machine run the block? (python3 in PATH) Only this probe may skip
// the suite: a MISSING BLOCK is a defect of the checkout, not of the machine,
// and gets its own failing test below — a reworded CI block must fail loudly,
// never silently skip the proof.
function python3Available() {
  const probe = spawnSync('python3', ['--version']);
  return !probe.error;
}

function extractToolCatalogBlock() {
  const { blocks } = extractCiShellBlocks(fs.readFileSync(CI_FILE, 'utf8'));
  return blocks.find((b) => b.owner === 'chart:lint' && b.text.includes('tool-catalog declaration discipline'));
}

function buildFixtureTree(tmpRoot, catalogKinds, kindSourceOverride) {
  const tools = catalogKinds.map((kind, i) => ({
    name: `tool_${i}`,
    source: 'mcp',
    server: 'scheduler',
    tool: `tool_${i}`,
    allow: true,
    risk: 'read',
    requires_approval: false,
    egress: 'internal',
    scopes: [],
    kind,
    text_fields: []
  }));
  fs.mkdirSync(path.join(tmpRoot, 'charts/genieai-assets/files'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'charts/genieai-umbrella/templates/services'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'components/agent-service/agent'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpRoot, 'charts/genieai-assets/files/agent-tool-catalog.json'),
    JSON.stringify({ version: 2, tools })
  );
  // The block also checks the web_search merge line stays kind-less.
  fs.writeFileSync(
    path.join(tmpRoot, 'charts/genieai-umbrella/templates/services/agent-service.yaml'),
    '$wsEntry := dict "name" "web_search"\n'
  );
  const source = kindSourceOverride ?? fs.readFileSync(path.join(ROOT, KIND_SOURCE), 'utf8');
  fs.writeFileSync(path.join(tmpRoot, KIND_SOURCE), source);
}

function runBlock(tmpRoot) {
  const block = extractToolCatalogBlock();
  if (!block) {
    throw new Error('the tool-catalog block vanished from .gitlab-ci.yml — see the extractability test');
  }
  fs.writeFileSync(path.join(tmpRoot, 'run.sh'), block.text);
  return spawnSync('bash', ['run.sh'], { cwd: tmpRoot, encoding: 'utf8' });
}

const describeIfPython = python3Available() ? describe : describe.skip;

describeIfPython('chart:lint tool-catalog kind pin reads the ToolKind source', () => {
  test('the tool-catalog block is extractable from .gitlab-ci.yml', () => {
    // A reworded print string or a changed block shape would make every
    // proof below vanish as a silent skip — this assertion is the tripwire.
    expect(extractToolCatalogBlock()).toBeDefined();
  });

  test('a catalog over the real vocabulary passes', () => {
    withTree('tool-catalog-pin-', {}, (tmpRoot) => {
      buildFixtureTree(tmpRoot, ['retrieval', 'fact', 'scratch']);
      const r = runBlock(tmpRoot);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('all clean');
    });
  });

  test('a kind outside the vocabulary fails (the gate can fail)', () => {
    withTree('tool-catalog-pin-', {}, (tmpRoot) => {
      buildFixtureTree(tmpRoot, ['retrieval', 'bogus']);
      const r = runBlock(tmpRoot);
      expect(r.status).not.toBe(0);
      expect(`${r.stdout}${r.stderr}`).toContain('unknown kind');
    });
  });

  test('the vocabulary follows kernel_contracts.py, not a hand copy', () => {
    // The SAME catalog against the unmutated source refuses 'draft'...
    const source = fs.readFileSync(path.join(ROOT, KIND_SOURCE), 'utf8');
    expect(source).not.toContain('draft');
    withTree('tool-catalog-pin-', {}, (tmpRoot) => {
      buildFixtureTree(tmpRoot, ['draft']);
      expect(runBlock(tmpRoot).status).not.toBe(0);

      // ...and the pin accepts it the moment the DEFINITION declares it —
      // proof the block reads the file, not a copied tuple. buildFixtureTree
      // overwrites every file it writes, so the same tree takes the second
      // pass directly.
      const mutated = source.replace(
        'ToolKind = Literal["retrieval", "fact", "scratch"]',
        'ToolKind = Literal["retrieval", "fact", "scratch", "draft"]'
      );
      expect(mutated).not.toBe(source);
      buildFixtureTree(tmpRoot, ['draft'], mutated);
      const r = runBlock(tmpRoot);
      expect(r.status).toBe(0);
    });
  });
});
