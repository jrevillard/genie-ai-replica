/**
 * PORT — model-config store (MR 4mc, #2711).
 *
 * The named remote-model configurations live in okf_model_configs
 * (adapter const). The once-per-process collection/index memo is
 * ADAPTER-side; the domain never names the collection.
 */
const PORT_MEMBERS = [
  'ensureCollection',
  'listConfigs',
  'nameTaken',
  'saveConfig',
  'getConfigDoc',
  'updateConfigDoc',
  'removeConfig',
  'deactivateAll',
  'getActiveConfig'
];
module.exports = { PORT_MEMBERS };

/**
 * @callback ensureCollection — create the collection + the unique name
 *   index once (idempotent; memo in the adapter).
 * @callback listConfigs — every config doc, active-first then name.
 * @callback nameTaken — the keys carrying a given config name (the domain
 *   applies the exceptKey exclusion).
 * @callback saveConfig — insert a full config doc.
 * @callback getConfigDoc — one config doc by key; not-found resolves null
 *   (the domain shapes the 404).
 * @callback updateConfigDoc — patch a config doc by key.
 * @callback removeConfig — delete by key.
 * @callback deactivateAll — set active:false on every active config.
 * @callback getActiveConfig — the single active config doc, or null.
 */

