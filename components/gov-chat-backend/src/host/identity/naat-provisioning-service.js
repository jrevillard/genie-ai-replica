'use strict';

// src/host/identity/naat-provisioning-service.js — the NAAT profile
// reconciliation service (GL#1238): a pushed Muslim profile (the NAAT
// outbox's replication payload) becomes Keycloak group memberships per the
// naat-data grant law, so OKF repository access follows the profile.
//
// The pure mapping lives in the domain (domain/naat/dimensions.js); the I/O
// arrives as injected ports (keycloak-groups, naat-profile-store) wired by
// the composition root — this file is orchestration only:
//
//   validate envelope → 409 stale-version gate → compute desired set →
//   FULL diff reconcile (adds AND removals, one pass) → persist last-applied
//   → return the applied result.
//
// Idempotency: the same payload replayed yields the same reconcile result —
// a replay with the SAME profileVersion re-runs the (converged, now no-op)
// diff and returns 200 with empty add/remove sets; only an OLDER
// profileVersion than last-applied answers 409 (the caller re-reads and
// re-pushes).
//
// Degradation: a KeycloakDegradedError is queued for a short internal retry
// (bounded, in-memory) and the caller gets the 202 signal — the retry either
// converges or expires with a logged error; the NAAT outbox re-pushes on its
// own schedule either way.
//
// The protected groups (naat-base, naat-curation) are unreachable here three
// ways: the domain never emits them, findGroupByName/addToGroup refuse them,
// and the diff below only ever computes against desired dimension groups.

const { validateEnvelope, computeDesiredSet } = require('../../domain/naat/dimensions');
const { assertPort } = require('../../domain/port-check');

const RETRY_MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 2000;
const RETRY_QUEUE_MAX = 500;

// genieSub becomes a document HANDLE (`UPDATE ${genieSub} IN users`) and a
// URL segment (GET /:genieSub). ArangoDB keys reject `/` outright and the
// handle form would split on it; gate the charset at the envelope instead of
// 500-ing inside the store. (The AQL itself is bind-parameterized — this is
// a shape gate, not an injection guard.)
const GENIE_SUB_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/;

class StaleProfileVersionError extends Error {
  constructor(appliedVersion, incomingVersion) {
    super(`stale profileVersion ${incomingVersion} (last applied: ${appliedVersion})`);
    this.name = 'StaleProfileVersionError';
    this.status = 409;
    this.appliedVersion = appliedVersion;
  }
}

class ProfileValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProfileValidationError';
    this.status = 400;
  }
}

// The short internal retry queue for degraded-Keycloak replications.
// Converged entries vanish; expired entries log and drop (the NAAT outbox
// re-push is the durable retry).
const retryQueue = [];
let retryTimer = null;

// Per-genieSub serialization: the realistic same-process race is the NAAT
// outbox replay racing the degraded-queue drain for the SAME user — both
// compute their diff against the same prior state and the loser's save
// would silently drop the winner's tracking. Chains per sub; the map holds
// only ACTIVE subs (entries delete on settle), so it cannot grow without
// bound.
const inFlightReconciles = new Map();

function queueForRetry(entry, deps) {
  while (retryQueue.length >= RETRY_QUEUE_MAX) {
    const dropped = retryQueue.shift();
    (deps.logger || console).warn('[NaatProvisioning] retry queue full — dropped oldest entry', {
      genieSub: dropped && dropped.payload && dropped.payload.genieSub
    });
  }
  retryQueue.push({ ...entry, attempts: entry.attempts || 0 });
  if (!retryTimer) {
    retryTimer = setInterval(() => drainRetryQueue(deps), RETRY_DELAY_MS);
    retryTimer.unref();
  }
}

async function drainRetryQueue(deps) {
  const log = deps.logger || console;
  const batch = retryQueue.splice(0, retryQueue.length);
  if (batch.length === 0) {
    clearInterval(retryTimer);
    retryTimer = null;
    return;
  }
  for (const entry of batch) {
    try {
      await module.exports.reconcile(entry.payload, { ...deps, isRetry: true });
      log.info('[NaatProvisioning] queued replication converged', {
        genieSub: entry.payload.genieSub,
        replicationId: entry.payload.replicationId
      });
    } catch (err) {
      if (err.degraded && entry.attempts + 1 < RETRY_MAX_ATTEMPTS) {
        retryQueue.push({ ...entry, attempts: entry.attempts + 1 });
        log.warn('[NaatProvisioning] retry attempt failed, requeued', {
          genieSub: entry.payload.genieSub,
          attempts: entry.attempts + 1
        });
      } else {
        log.error('[NaatProvisioning] queued replication expired', {
          genieSub: entry.payload.genieSub,
          replicationId: entry.payload.replicationId,
          error: err.message
        });
      }
    }
  }
}

/**
 * @param {Object} deps - injected by the composition root (setAdapterFactories)
 * @param {Function} deps.createGroups - () => keycloak-groups port
 * @param {Function} deps.createStore - () => naat-profile-store port
 * @param {Function} deps.getDb - resolves the live Arango handle
 * @param {Object} [deps.logger]
 */
let adapterFactories = null;
function setAdapterFactories(factories) {
  if (typeof factories.createGroups !== 'function' || typeof factories.createStore !== 'function') {
    throw new TypeError('NaatProvisioningService: adapter factories must be functions');
  }
  adapterFactories = factories;
}

function portsFor(deps) {
  if (!adapterFactories) throw new Error('NaatProvisioningService: adapter factories were not injected');
  const groups = adapterFactories.createGroups();
  assertPort(groups, 'keycloak-groups', ['listUserGroups', 'addToGroup', 'removeFromGroup', 'findGroupByName']);
  const store = adapterFactories.createStore({ getDb: deps.getDb });
  assertPort(store, 'naat-profile-store', ['getApplied', 'saveApplied']);
  return { groups, store };
}

const service = {
  setAdapterFactories,

  /**
   * Diagnostics: the applied groups + last replication info (ops + the NAAT
   * dead-letter debugger).
   */
  async getApplied(genieSub, deps = {}) {
    const { store } = portsFor(deps);
    const state = await store.getApplied(genieSub);
    if (!state) return { genieSub, applied: null };
    return {
      genieSub,
      applied: {
        groups: [...(state.appliedGroups || [])].sort(),
        removedGroups: state.removedGroups || [],
        profileVersion: state.profileVersion,
        replicationId: state.replicationId,
        iss: state.iss,
        appliedAt: state.appliedAt,
        sectGated: (state.appliedGroups || []).some((g) => g.startsWith('naat-sect-'))
      }
    };
  },

  /**
   * Reconcile one replication payload. See the module header for the shape.
   * @param {{genieSub, iss, profile, profileVersion, replicationId}} payload
   * @returns {{applied: {added: string[], removed: string[]}, anomalies: object[], skipped: object[]}}
   * @throws ProfileValidationError (400) · StaleProfileVersionError (409) ·
   *         KeycloakDegradedError (degraded → 202 by the router)
   */
  async reconcile(payload, deps = {}) {
    const genieSubKey = payload && typeof payload.genieSub === 'string' ? payload.genieSub : null;
    const previous = genieSubKey ? inFlightReconciles.get(genieSubKey) : null;
    const run = (previous ? previous.catch(() => {}) : Promise.resolve()).then(() => reconcileOnce(payload, deps));
    if (genieSubKey) {
      inFlightReconciles.set(genieSubKey, run);
      // both handlers: a bare finally() would fork an UNHANDLED rejection
      // (the caller handles run, not run's cleanup fork)
      run.then(
        () => {
          if (inFlightReconciles.get(genieSubKey) === run) inFlightReconciles.delete(genieSubKey);
        },
        () => {
          if (inFlightReconciles.get(genieSubKey) === run) inFlightReconciles.delete(genieSubKey);
        }
      );
    }
    return run;
  }
};

async function reconcileOnce(payload, deps = {}) {
  {
    const log = deps.logger || console;
    const { groups, store } = portsFor(deps);

    const { genieSub, iss, profile, profileVersion, replicationId } = payload || {};
    if (!genieSub || typeof genieSub !== 'string') {
      throw new ProfileValidationError('genieSub is required');
    }
    if (!GENIE_SUB_PATTERN.test(genieSub)) {
      throw new ProfileValidationError('genieSub has an invalid shape');
    }
    if (!Number.isInteger(profileVersion) || profileVersion < 1) {
      throw new ProfileValidationError('profileVersion must be a positive integer');
    }
    const envelope = validateEnvelope(profile, deps.dimensionsSpec);
    if (!envelope.ok) throw new ProfileValidationError(envelope.error);

    // Stale-version gate. Same-version replay = the converged re-run (200,
    // empty diff); strictly-older = 409 (caller re-reads and re-pushes).
    const applied = await store.getApplied(genieSub);
    if (applied && profileVersion < applied.profileVersion) {
      throw new StaleProfileVersionError(applied.profileVersion, profileVersion);
    }

    const { groups: desired, skipped, anomalies } = computeDesiredSet(profile, deps.dimensionsSpec);
    for (const s of skipped) {
      log.warn('[NaatProvisioning] dimension value skipped', {
        genieSub,
        replicationId,
        dimension: s.dimension,
        value: s.value,
        reason: s.reason
      });
    }
    for (const a of anomalies) {
      log.warn('[NaatProvisioning] mapping anomaly', { genieSub, replicationId, ...a });
    }

    // The desired set is dimension groups only; the CURRENT set may contain
    // fixed groups (naat-base via defaultGroups, naat-curation for stewards)
    // — removals consider ONLY previously-applied dimension groups, so a
    // fixed group is structurally never removed.
    const current = await groups.listUserGroups(genieSub);
    const currentNames = new Map(current.map((g) => [g.name, g.id]));
    const previouslyApplied = (applied && applied.appliedGroups) || [];
    const previouslyRemoved = (applied && applied.removedGroups) || [];

    const desiredSet = new Set(desired);

    const toAdd = desired.filter((name) => !currentNames.has(name));
    // A removal candidate = a group the last apply added that is no longer
    // desired. Groups the replicator never applied (fixed/manual groups) are
    // invisible to removals.
    const toRemove = previouslyApplied.filter((name) => !desiredSet.has(name));

    // Resolve ids for the adds (missing realm group → create nothing; log —
    // group presence is the deployment's realm import's job).
    const added = [];
    for (const name of toAdd) {
      let id = currentNames.get(name) || null;
      if (!id) {
        const found = await groups.findGroupByName(name);
        if (!found) {
          log.warn('[NaatProvisioning] realm group missing — not provisioned', {
            genieSub,
            replicationId,
            group: name
          });
          continue;
        }
        id = found.id;
      }
      await groups.addToGroup(genieSub, id);
      added.push(name);
    }

    // Removals resolve through the CURRENT membership listing (it carries
    // the id); a group already gone from the realm just drops out.
    const removed = [];
    for (const name of toRemove) {
      const id = currentNames.get(name);
      if (!id) {
        removed.push(name);
        continue;
      }
      await groups.removeFromGroup(genieSub, id);
      removed.push(name);
    }

    // Persist last-applied: applied = the union of everything the replicator
    // now has in force (previous applies that survived this diff + this
    // diff's adds); removed accumulates the removal history for diagnostics.
    const inForce = [...new Set([...previouslyApplied.filter((g) => desiredSet.has(g)), ...added])];
    const now = new Date().toISOString();
    try {
      await store.saveApplied(genieSub, {
        profile,
        profileVersion,
        appliedGroups: inForce,
        removedGroups: [...new Set([...previouslyRemoved, ...removed])].filter((g) => !inForce.includes(g)),
        replicationId: replicationId || null,
        iss: iss || null,
        appliedAt: now
      });
    } catch (err) {
      // Lost the version CAS (a concurrent apply won the race). Re-read so
      // the 409 carries the REAL current version — the outbox re-reads,
      // re-pushes and converges.
      if (err && err.versionConflict) {
        const fresh = await store.getApplied(genieSub);
        throw new StaleProfileVersionError(fresh ? fresh.profileVersion : 0, profileVersion);
      }
      throw err;
    }

    log.info('[NaatProvisioning] reconciled', {
      genieSub,
      replicationId,
      profileVersion,
      added,
      removed,
      anomalies: anomalies.length,
      skipped: skipped.length
    });
    return { applied: { added, removed }, anomalies, skipped };
  }
}

module.exports = {
  ...service,
  queueForRetry,
  drainRetryQueue,
  StaleProfileVersionError,
  ProfileValidationError,
  _retryQueue: retryQueue
};
