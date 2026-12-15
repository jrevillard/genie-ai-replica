'use strict';

// src/domain/naat/dimensions.js — the PURE rules of the NAAT profile →
// Keycloak-group mapping (the naat-data grant law: "THE NAAT MUSLIM PROFILE
// SELECTS REPO HEADS"). The dimensions SPEC is CONFIG, not code: it arrives
// injected (components/gov-chat-backend/config/naat-profile-dimensions.json,
// generated from naat-data's import tables). This module validates a pushed
// profile against that spec and computes the DESIRED SET of naat-<dim>-<value>
// groups — it never talks to Keycloak, ArangoDB or the network (gate R1).
//
// The law this module enforces (work order GL#1238 + owner rulings 2026-12-14):
//   - a bare "shia" NEVER arrives (the FTU asks the sub-choice); if one does,
//     provision NOTHING sect-gated and log — never collapse shia → shia-twelver
//     (no creed attributed undeclared);
//   - unknown/blank dimension values SKIP with a reason (never block the rest);
//   - calcMethod is NEVER a group, ever (neverDimensions);
//   - naat-base / naat-curation are fixed Keycloak assignments (defaultGroups /
//     stewards) — the replicator's desired set NEVER contains them;
//   - values that are vocabulary-valid but carry no delivered groups
//     (maliki, ibadi, tariqa) produce ZERO groups — no invented groups;
//   - inconsistent combinations (shia + hanafi) map independently and are
//     reported as anomalies, never rejected.

const BASE_GROUP = 'naat-base';

/**
 * Validate a pushed profile payload body against the spec.
 * @param {Object} profile - the pushed profile (sect/madhhab/manhaj/ormas/…)
 * @param {Object} spec - the committed dimensions spec
 * @returns {{ok: boolean, error?: string}} 400-class malformed detection:
 *   missing required envelope fields or a non-object profile. UNKNOWN VALUES
 *   are NOT a 400 (they skip with a log); a malformed BODY is.
 */
function validateEnvelope(profile, spec) {
  if (!spec || !spec.dimensions) return { ok: false, error: 'dimensions spec missing' };
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
    return { ok: false, error: 'profile must be an object' };
  }
  return { ok: true };
}

/**
 * Normalize a raw dimension value: trim + lowercase (the payload is
 * human-originated; the vocabulary is lowercase kebab).
 */
function normalizeValue(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/**
 * Compute the desired group set for one profile.
 * @param {Object} profile
 * @param {Object} spec
 * @returns {{
 *   groups: string[],
 *   skipped: {dimension: string, value: string, reason: string}[],
 *   anomalies: {code: string, detail: string}[],
 *   sectGatedProvisioned: boolean
 * }} groups are sorted + deduplicated. sectGatedProvisioned is false when the
 *   sect was skipped/unknown — a bare-"shia" push then provisions nothing
 *   creed-gated (its madhhab/ormas groups still apply; the ANOMALY says why).
 */
function computeDesiredSet(profile, spec) {
  const groups = new Set();
  const skipped = [];
  const anomalies = [];
  const dims = spec.dimensions;
  let sectGatedProvisioned = false;
  let sectSeenConfession = null;
  let madhhabSeen = null;

  for (const [dimName, dimSpec] of Object.entries(dims)) {
    // calcMethod (neverDimensions) is structurally not a group dimension.
    if ((spec._meta.neverDimensions || []).includes(dimName)) continue;
    // v1Ignored dimensions: the spec carries them, the v1 payload does not.
    // If a payload DOES carry one early, reconcile it anyway (forward-safe) —
    // its values have no groups until naat-data grants the layer, so the
    // behavior degrades to skipped-no-groups, never to a wrong group.
    const raw = profile[dimName];
    if (raw === undefined || raw === null || (Array.isArray(raw) && raw.length === 0)) continue;

    const values = Array.isArray(raw) ? raw : [raw];
    for (const rawValue of values) {
      const value = normalizeValue(rawValue);
      if (!value) {
        skipped.push({ dimension: dimName, value: String(rawValue), reason: 'blank' });
        continue;
      }
      const entry = dimSpec.values[value];
      if (!entry) {
        skipped.push({ dimension: dimName, value, reason: 'unknown-value' });
        continue;
      }
      if (dimName === 'sect') {
        sectGatedProvisioned = entry.groups.length > 0 || sectGatedProvisioned;
        sectSeenConfession = sectSeenConfession || value;
      }
      if (dimName === 'madhhab' && !Array.isArray(raw)) madhhabSeen = value;
      for (const g of entry.groups) groups.add(g);
    }
  }

  // The bare-shia guard: the vocabulary has no "shia" value, so it lands in
  // skipped as unknown-value. If THAT happened while no declared confession
  // was provisioned, raise the anomaly the work order demands (provisioned
  // nothing sect-gated — the creed stays undeclared, never defaulted).
  const bareShia = skipped.find((s) => s.dimension === 'sect' && s.value === 'shia');
  if (bareShia && !sectSeenConfession) {
    anomalies.push({
      code: 'bare-shia-no-subchoice',
      detail:
        'a bare "shia" arrived with no declared sub-choice — NOTHING sect-gated was provisioned (no undeclared creed)'
    });
  }
  // Independent mapping of inconsistent combos (e.g. shia + hanafi): both
  // groups apply, the combination is REPORTED, not rejected.
  const confession = sectSeenConfession || '';
  if (madhhabSeen && confession && !confession.startsWith('sunni') && !confession.startsWith('ibadi')) {
    anomalies.push({
      code: 'cross-school-combination',
      detail: `sect=${confession} carried madhhab=${madhhabSeen} — mapped independently per dimension`
    });
  }

  // Defense in depth: the never-groups can never enter the desired set here
  // (they are not in any spec value's groups), but assert it anyway — a
  // hand-edited spec must fail LOUDLY here rather than silently grant a
  // curator group to a profile push.
  const never = new Set(spec._meta.neverGroups || []);
  for (const g of [...groups]) {
    if (never.has(g)) throw new Error(`naat-profile: desired set contains protected group ${g} — the spec is corrupt`);
    // Every desired group must be a dimension group: naat-<dim>-<value>.
    if (!/^naat-(sect|madhhab|manhaj|ormas|lang|tariqa)-/.test(g)) {
      throw new Error(`naat-profile: desired set contains non-dimension group ${g} — the spec is corrupt`);
    }
  }

  return { groups: [...groups].sort(), skipped, anomalies, sectGatedProvisioned };
}

module.exports = { BASE_GROUP, validateEnvelope, computeDesiredSet, normalizeValue };
