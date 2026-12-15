'use strict';

// src/ports/keycloak-groups.js — the group-membership capability the NAAT
// profile reconciler needs from the identity provider: read a user's group
// memberships, add and remove memberships, resolve a group by name. Written
// in business vocabulary — never the Admin REST surface (a port with
// `put(path)` is the leak signal).

/**
 * @typedef {Object} KeycloakGroups
 * @property {(sub: string) => Promise<{id: string, name: string}[]>} listUserGroups
 *   The groups the user currently belongs to (id + name).
 * @property {(sub: string, groupId: string) => Promise<void>} addToGroup
 *   Add the user to the group (idempotent-safe: the connector tolerates an
 *   already-member state).
 * @property {(sub: string, groupId: string) => Promise<void>} removeFromGroup
 *   Remove the user from the group (idempotent-safe: tolerates not-a-member).
 * @property {(name: string) => Promise<{id: string, name: string}|null>} findGroupByName
 *   Exact-name group lookup; null when the realm has no such group.
 */

module.exports = {};
