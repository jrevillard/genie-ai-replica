'use strict';

/**
 * #2302 — setup provisions the eval-tuning-admins group.
 *
 * The evaluation-context machinery resolves a context's principal from the
 * realm roles carried by its declared GROUPS, so without a group carrying
 * tools-admin no composable context can resolve as superadmin — the
 * pre-ingestion measurement capability (#2274) is unreachable. The group
 * was created by hand in a live deployment; the realm import (kcc) is the
 * provisioning that must do it itself, on every fresh setup, idempotently.
 *
 * This is the owning boundary: the realm file IS the provisioning. The CI
 * copy gate (cmp -s charts/genieai-assets/files/genie-realm.yaml
 * configs/keycloak/genie-realm.yaml) keeps the chart copy identical, and
 * realm-placeholder-export-check.py keeps the placeholder set consistent —
 * neither reads the GROUP structure, which is exactly what this suite pins.
 */

const fs = require('fs');
const path = require('path');
const YAML = require('yaml');

const REPO = path.join(__dirname, '../../..');
const realmPath = path.join(REPO, 'configs/keycloak/genie-realm.yaml');
const realmSrc = fs.readFileSync(realmPath, 'utf8');
const realm = YAML.parse(realmSrc);

function findGroup(name) {
  return (realm.groups || []).find((g) => g.name === name);
}

describe('#2302 — setup provisions the eval-tuning-admins group', () => {
  test('the realm declares the eval-tuning-admins group', () => {
    expect(findGroup('eval-tuning-admins')).toBeTruthy();
  });

  test('the group carries the tools-admin realm role (the declareable superadmin principal)', () => {
    const group = findGroup('eval-tuning-admins');
    expect(group.realmRoles).toContain('tools-admin');
  });

  test('the seeded superadmin account is a member of the group', () => {
    // kcc 6.5.0-26 has NO members field on GroupRepresentation (the jackson
    // mapper rejects it — "Unrecognized field members"), and its user import
    // carries the group reconciliation (groupsToAdd/groupsToDelete — "Add
    // groups {} to user '{}' in realm '{}'"). Membership therefore rides the
    // USER entry, not the group.
    const group = findGroup('eval-tuning-admins');
    expect(group.members).toBeUndefined();
    const admin = (realm.users || []).find((u) => u.username === '$(env:GENIE_ADMIN_USERNAME)');
    expect(admin).toBeTruthy();
    expect(admin.groups).toContain('eval-tuning-admins');
  });

  test('the group\u2019s purpose is stated in the provisioning file itself', () => {
    // the purpose comment is a deliverable criterion (#2302): a reader of the
    // realm file must learn WHY the group exists
    const block = realmSrc.slice(realmSrc.indexOf('eval-tuning-admins'));
    expect(block).toMatch(/evaluation context/i);
  });

  test('the chart copy of the realm is in sync (the CI cmp gate, mirrored locally)', () => {
    const chartCopy = fs.readFileSync(path.join(REPO, 'charts/genieai-assets/files/genie-realm.yaml'), 'utf8');
    expect(chartCopy).toBe(realmSrc);
  });
});
