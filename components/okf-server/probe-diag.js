process.env.OKF_GUARD_SELF_SUBJECT = 'garbage';
const svc = require('./services/head-test-service');
const repositoryService = require('./services/repository-service');
const fm = require('./services/frontmatter-service');
const v = [1,0,0,0,0,0,0,0];
console.log("PROBE patch target same object: svc module " + (typeof svc.guardSuggestions));
repositoryService.getById = async (id) => { console.log("PROBE getById called: " + id); return { _key: id, name: "probe", lifecycle_state: "draft", head: { vector: v, per_field: { topic: [v], entity: [], keyword: [], forbidden_vectors: [] } }, frontmatter: { topic: ["own-subject"], updated_at: "x" } }; };
fm.teiEmbed = async (texts) => { console.log("PROBE teiEmbed called: " + texts.length); return texts.map(() => v); };
(async () => {
  const out = await svc.guardSuggestions("probe2343", ["candidate-tag"], {});
  console.log("PROBE out: " + JSON.stringify(out));
  process.exit(0);
})().catch((e) => { console.error("PROBE ERROR " + e.message); process.exit(1); });
