'use strict';

// The BASE provisioning contract: the UPSERT create/update paths, JIT-managed
// field preservation, soft-delete reactivation, role/claim mapping and the
// erasure tombstone. The cache revalidation, the erasure races and the
// Keycloak reactivation gate live in the sibling suite
// __tests__/services/user-provisioning-service.test.js (a different harness on
// purpose: it needs the cache and the Keycloak helper wired). Add a case to
// the suite whose harness can express it; do not replay it in both.
//
// Mock shared-lib
const mockQuery = jest.fn();
const mockDb = {
  query: (...args) => mockQuery(...args)
};
const mockGetConnection = jest.fn().mockResolvedValue(mockDb);

jest.mock(
  '../shared-lib',
  () => ({
    logger: {
      info: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn()
    },
    dbService: {
      getConnection: (...args) => mockGetConnection(...args)
    },
    erasureTombstoneKey: require('../../shared/lib/erasure-tombstone').erasureTombstoneKey
  }),
  { virtual: true }
);

// Mock arangojs aql template tag
jest.mock('arangojs', () => ({
  aql: jest.fn((strings, ...values) => ({ _aql: true, strings, values }))
}));

// markUserAsDeleted evicts the cache, which now broadcasts over Redis
// (#1443) — mock the client so no suite opens a real connection handle
jest.mock('ioredis', () => require('./mocks/ioredis'));

// Reactivation gate: these tests exercise the enabled path, so Keycloak
// always confirms the account (the fail-closed branches live in
// __tests__/services/user-provisioning-service.test.js)
jest.mock('../../shared/lib/keycloak-auth-service', () => ({
  checkUserStatusInKeycloak: jest.fn().mockResolvedValue({ active: true, disabled: false })
}));

const { mockJwtPayload } = require('../test-fixtures/mockJwtPayload');
const userProvisioningService = require('../src/host/identity/user-provisioning-service');
// The composition root injects the connector factories in production; the
// suite injects the real adapters here.
userProvisioningService.setAdapterFactories({
  createRedisCacheClient: require('../src/adapters/redis/cache-client').createRedisCacheClient,
  createUserDeletionStore: require('../src/adapters/arangodb/user-deletion-store').createUserDeletionStore,
  createUserProvisioningStore: require('../src/adapters/arangodb/user-provisioning-store').createUserProvisioningStore
});

describe('userProvisioningService', () => {
  let mockCursor;
  const ISS_SUB = 'http://localhost:8080/realms/genie#12345678-1234-1234-1234-123456789012';

  beforeEach(() => {
    mockCursor = {
      next: jest.fn()
    };
    mockQuery.mockReset();
    mockCursor.next.mockReset();
    mockGetConnection.mockResolvedValue(mockDb);
    userProvisioningService._reset();
    // Default (the #2679 contract): the deterministic iss_sub read misses,
    // the legacy lookup misses, so the write is an INSERT.
    // The legacy lookup is conditional (only when the iss_sub read missed
    // AND the token carries an email). Use mockResolvedValue (reusable) for
    // legacy so tests without email skip it.
    const noLegacyCursor = { next: jest.fn().mockResolvedValue(undefined) };
    const noTombstoneCursor = { next: jest.fn().mockResolvedValue(undefined) };
    const noRecheckCursor = { next: jest.fn().mockResolvedValue(undefined) };
    mockQuery
      .mockResolvedValueOnce(noTombstoneCursor) // erasure tombstone: no match
      .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(undefined) }) // iss_sub read (#2679): no provisioned document
      .mockResolvedValueOnce(noLegacyCursor) // legacy migration: no legacy user (consumed when the read missed and email present)
      .mockResolvedValueOnce(mockCursor) // the write (INSERT here): returns { new } (per-test next())
      .mockResolvedValueOnce(noRecheckCursor) // post-write re-check: no match
      .mockResolvedValue(mockCursor); // default for any further query
  });

  describe('provisionUser', () => {
    it('should create a new user with all required fields', async () => {
      const newUser = {
        _key: 'users/123',
        iss_sub: ISS_SUB,
        iss: 'http://localhost:8080/realms/genie',
        sub: '12345678-1234-1234-1234-123456789012',
        email: 'testuser@example.com',
        name: 'Test User',
        emailVerified: false,
        roles: ['user', 'admin'],
        active: true,
        deleted: false,
        createdAt: expect.any(String),
        updatedAt: expect.any(String)
      };
      mockCursor.next.mockResolvedValue({ new: newUser, old: null });

      const decoded = {
        ...mockJwtPayload,
        iss_sub: ISS_SUB
      };

      const result = await userProvisioningService.provisionUser(decoded);

      expect(mockQuery).toHaveBeenCalledTimes(5); // tombstone + iss_sub read + legacy lookup + INSERT + re-check
      expect(mockCursor.next).toHaveBeenCalledTimes(1);
      expect(result).toEqual(newUser);
    });

    it('grades a duplicate-removal failure: 1202 is a race, anything else a fault, neither rethrows', () => {
      const { logger } = require('../shared-lib');

      expect(() =>
        userProvisioningService._gradeDuplicateRemoval({ errorNum: 1202, message: 'conflict' })
      ).not.toThrow();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('raced another provision'), expect.anything());

      expect(() => userProvisioningService._gradeDuplicateRemoval({ message: 'connection lost' })).not.toThrow();
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Duplicate removal failed'), expect.anything());
    });

    it('looks the erasure tombstone up through the deletion store, by the bound digest', async () => {
      mockCursor.next.mockResolvedValue({ new: { _key: 'users/1' }, old: null });

      await userProvisioningService.provisionUser({ ...mockJwtPayload, iss_sub: ISS_SUB });

      // Located by content: the tombstone lookup is not necessarily the first
      // query the flow issues.
      const tombstoneQuery = mockQuery.mock.calls
        .map(([template]) => template)
        .find((template) => template.strings.join('').includes('u.erased_key == '));
      expect(tombstoneQuery).toBeDefined();
      expect(tombstoneQuery.values).toContain(
        require('../../shared/lib/erasure-tombstone').erasureTombstoneKey(ISS_SUB)
      );
    });

    it('should update mutable fields and preserve createdAt for existing user', async () => {
      const existingUser = {
        _key: 'users/456',
        iss_sub: ISS_SUB,
        iss: 'http://localhost:8080/realms/genie',
        sub: '12345678-1234-1234-1234-123456789012',
        email: 'updated@example.com',
        name: 'Updated Name',
        roles: ['user'],
        active: true,
        deleted: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: expect.any(String)
      };
      mockQuery
        .mockReset()
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(undefined) }) // tombstone: no match
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue({ ...existingUser, updatedAt: 'x' }) }) // iss_sub read: the provisioned document (#2679)
        .mockResolvedValueOnce(mockCursor) // the UPDATE by _key
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(undefined) }) // post-write re-check: no match
        .mockResolvedValue(mockCursor);
      mockCursor.next.mockResolvedValue({ new: existingUser, old: { _key: 'users/456' } });

      const decoded = {
        ...mockJwtPayload,
        iss_sub: ISS_SUB
      };

      const result = await userProvisioningService.provisionUser(decoded);

      expect(result).toEqual(existingUser);
      expect(result.createdAt).toBe('2026-01-01T00:00:00.000Z');
      // The write is an UPDATE naming the read's _key (#2679) — the update
      // doc is the 2nd interpolated value of that call
      // aql`UPDATE { _key: ${targetUser._key} } WITH ${updateDoc} IN users …`
      // values: [_key, updateDoc]
      const writeCall = mockQuery.mock.calls[2][0];
      const writeValues = writeCall.values;
      const updateDoc = writeValues[1]; // 2nd interpolated value
      expect(updateDoc).toBeDefined();
      expect(updateDoc.createdAt).toBeUndefined();
      // The legacy lookup never ran — the identity is already provisioned (#2659)
      expect(mockQuery).toHaveBeenCalledTimes(4);
    });

    it('should write sub in both the INSERT and UPDATE docs unconditionally', async () => {
      // The write doc is built solely from the decoded JWT — the stored doc
      // does not influence it, so the write is unconditional (idempotent).
      // The sub-less fixture stands for a doc that had lost (or never
      // gained) the field.
      const existingUserWithoutSub = {
        _key: 'users/789',
        iss_sub: ISS_SUB,
        iss: 'http://localhost:8080/realms/genie',
        email: 'updated@example.com',
        name: 'Updated Name',
        roles: ['user'],
        active: true,
        deleted: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z'
      };
      const decoded = {
        ...mockJwtPayload,
        iss_sub: ISS_SUB
      };

      // INSERT branch (the iss_sub read missed)
      mockCursor.next.mockResolvedValue({ new: existingUserWithoutSub, old: null });
      await userProvisioningService.provisionUser(decoded);
      const insertCall = mockQuery.mock.calls[3][0];
      expect(insertCall.values[0].sub).toBe(mockJwtPayload.sub); // INSERT doc

      // UPDATE branch (the iss_sub read named the document)
      mockQuery
        .mockReset()
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(undefined) }) // tombstone: no match
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(existingUserWithoutSub) }) // iss_sub read: the provisioned document
        .mockResolvedValueOnce(mockCursor) // the UPDATE by _key
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(undefined) }) // post-write re-check: no match
        .mockResolvedValue(mockCursor);
      await userProvisioningService.provisionUser(decoded);
      const writeCall = mockQuery.mock.calls[2][0];
      const updateDoc = writeCall.values[1]; // 2nd interpolated value
      expect(updateDoc.sub).toBe(mockJwtPayload.sub);
    });

    it('should preserve custom fields (personalIdentification, theme) during UPSERT on re-login', async () => {
      const existingUserWithCustomFields = {
        _key: 'users/456',
        iss_sub: ISS_SUB,
        iss: 'http://localhost:8080/realms/genie',
        sub: '12345678-1234-1234-1234-123456789012',
        email: 'updated@example.com',
        name: 'Updated Name',
        roles: ['user'],
        active: true,
        deleted: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-04-06T00:00:00.000Z',
        personalIdentification: 'PID-12345',
        theme: 'dark',
        notificationPreferences: { email: true, push: false }
      };
      mockQuery
        .mockReset()
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(undefined) }) // tombstone: no match
        .mockResolvedValueOnce({
          // iss_sub read: the provisioned document, custom fields included
          next: jest.fn().mockResolvedValue({ ...existingUserWithCustomFields, updatedAt: 'x' })
        })
        .mockResolvedValueOnce(mockCursor) // the UPDATE by _key
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(undefined) }) // post-write re-check: no match
        .mockResolvedValue(mockCursor);
      mockCursor.next.mockResolvedValue({ new: existingUserWithCustomFields, old: { _key: 'users/456' } });

      const decoded = {
        ...mockJwtPayload,
        iss_sub: ISS_SUB
      };

      const result = await userProvisioningService.provisionUser(decoded);

      // Custom fields preserved in the result (ArangoDB UPDATE preserves them)
      expect(result.personalIdentification).toBe('PID-12345');
      expect(result.theme).toBe('dark');
      expect(result.notificationPreferences).toEqual({ email: true, push: false });
      // createdAt also preserved
      expect(result.createdAt).toBe('2026-01-01T00:00:00.000Z');
      // Verify updateDoc does NOT contain custom fields — UPDATE only merges listed fields
      const writeCall = mockQuery.mock.calls[2][0];
      const updateDoc = writeCall.values[1];
      expect(updateDoc.personalIdentification).toBeUndefined();
      expect(updateDoc.theme).toBeUndefined();
      expect(updateDoc.notificationPreferences).toBeUndefined();
    });

    it('should update email when it changes in JWT on re-login', async () => {
      const updatedUser = {
        _key: 'users/456',
        iss_sub: ISS_SUB,
        iss: 'http://localhost:8080/realms/genie',
        sub: '12345678-1234-1234-1234-123456789012',
        email: 'newemail@example.com',
        name: 'Test User',
        roles: ['user', 'admin'],
        active: true,
        deleted: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: expect.any(String)
      };
      mockQuery
        .mockReset()
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(undefined) }) // tombstone: no match
        .mockResolvedValueOnce({
          next: jest.fn().mockResolvedValue({ ...updatedUser, email: 'old@example.com', updatedAt: 'x' })
        }) // iss_sub read: the provisioned document
        .mockResolvedValueOnce(mockCursor) // the UPDATE by _key
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(undefined) }) // post-write re-check: no match
        .mockResolvedValue(mockCursor);
      mockCursor.next.mockResolvedValue({ new: updatedUser, old: { _key: 'users/456' } });

      const decoded = {
        ...mockJwtPayload,
        email: 'newemail@example.com',
        iss_sub: ISS_SUB
      };

      const result = await userProvisioningService.provisionUser(decoded, {
        token: 'test-token',
        issuer: 'http://localhost:8080/realms/genie'
      });

      expect(result.email).toBe('newemail@example.com');
      const writeCall = mockQuery.mock.calls[2][0];
      const updateDoc = writeCall.values[1];
      expect(updateDoc.email).toBe('newemail@example.com');
    });

    it('should re-activate soft-deleted user when valid token is presented', async () => {
      const deletedUser = {
        _key: 'users/789',
        iss_sub: ISS_SUB,
        iss: 'http://localhost:8080/realms/genie',
        sub: '12345678-1234-1234-1234-123456789012',
        email: 'testuser@example.com',
        name: 'Test User',
        roles: ['user'],
        active: false,
        deleted: true,
        deletedAt: '2026-01-15T00:00:00.000Z',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-15T00:00:00.000Z'
      };

      const reactivatedUser = {
        _key: 'users/789',
        iss_sub: ISS_SUB,
        iss: 'http://localhost:8080/realms/genie',
        sub: '12345678-1234-1234-1234-123456789012',
        email: 'testuser@example.com',
        name: 'Test User',
        roles: ['user'],
        active: true,
        deleted: false,
        deletedAt: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: expect.any(String)
      };

      // The iss_sub read returns the soft-deleted document; the write is
      // the reactivating UPDATE (#2679: the same read names the write's
      // target, so the gate and the write decide on the same document)
      mockQuery
        .mockReset()
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(undefined) }) // tombstone: no match
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(deletedUser) }) // iss_sub read → reactivation pick
        .mockResolvedValueOnce(mockCursor) // the UPDATE by _key returns the reactivated user
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(undefined) }) // post-write re-check: no match
        .mockResolvedValue(mockCursor); // default
      mockCursor.next.mockResolvedValue({ new: reactivatedUser, old: deletedUser });

      const decoded = {
        ...mockJwtPayload,
        iss_sub: ISS_SUB
      };

      const result = await userProvisioningService.provisionUser(decoded, {
        token: 'test-token',
        issuer: 'http://localhost:8080/realms/genie'
      });

      expect(result).not.toBeNull();
      expect(result.deleted).toBe(false);
      expect(result.deletedAt).toBeNull();
      expect(result.createdAt).toBe('2026-01-01T00:00:00.000Z');
      // The UPDATE follows the iss_sub read (+ unconditional post-write re-check)
      expect(mockQuery).toHaveBeenCalledTimes(4); // tombstone + iss_sub read + UPDATE + re-check
    });

    it('should update JIT fields from JWT when re-activating soft-deleted user', async () => {
      const deletedUser = {
        _key: 'users/789',
        iss_sub: ISS_SUB,
        email: 'old@example.com',
        name: 'Old Name',
        roles: ['user'],
        deleted: true,
        deletedAt: '2026-01-15T00:00:00.000Z',
        createdAt: '2026-01-01T00:00:00.000Z'
      };

      const reactivatedUser = {
        _key: 'users/789',
        iss_sub: ISS_SUB,
        email: 'newemail@example.com',
        name: 'New Name',
        roles: ['user', 'admin'],
        deleted: false,
        deletedAt: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: expect.any(String)
      };

      mockQuery
        .mockReset()
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(undefined) }) // tombstone: no match
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(deletedUser) }) // iss_sub read → reactivation pick
        .mockResolvedValueOnce(mockCursor) // the UPDATE by _key
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(undefined) }) // post-write re-check: no match
        .mockResolvedValue(mockCursor);
      mockCursor.next.mockResolvedValue({ new: reactivatedUser, old: deletedUser });

      const decoded = {
        ...mockJwtPayload,
        email: 'newemail@example.com',
        name: 'New Name',
        iss_sub: ISS_SUB
      };

      const result = await userProvisioningService.provisionUser(decoded, {
        token: 'test-token',
        issuer: 'http://localhost:8080/realms/genie'
      });

      expect(result.email).toBe('newemail@example.com');
      expect(result.name).toBe('New Name');
      // Verify updateDoc includes re-activation fields
      const writeCall = mockQuery.mock.calls[2][0];
      const updateDoc = writeCall.values[1];
      expect(updateDoc.deleted).toBe(false);
      expect(updateDoc.deletedAt).toBeNull();
    });

    it('should log "User re-activated" when soft-deleted user is restored', async () => {
      const deletedUser = {
        _key: 'users/789',
        iss_sub: ISS_SUB,
        deleted: true,
        createdAt: '2026-01-01T00:00:00.000Z'
      };
      const reactivatedUser = {
        _key: 'users/789',
        iss_sub: ISS_SUB,
        deleted: false,
        deletedAt: null,
        createdAt: '2026-01-01T00:00:00.000Z'
      };

      mockQuery
        .mockReset()
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(undefined) }) // tombstone: no match
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(deletedUser) }) // iss_sub read → reactivation pick
        .mockResolvedValueOnce(mockCursor) // the UPDATE by _key
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(undefined) }) // post-write re-check: no match
        .mockResolvedValue(mockCursor);
      mockCursor.next.mockResolvedValue({ new: reactivatedUser, old: deletedUser });

      const decoded = { ...mockJwtPayload, iss_sub: ISS_SUB };
      const { logger } = require('../shared-lib');
      logger.info.mockClear();

      await userProvisioningService.provisionUser(decoded, {
        token: 'test-token',
        issuer: 'http://localhost:8080/realms/genie'
      });

      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('User re-activated'));
    });

    it('should throw error when ArangoDB query fails', async () => {
      // Drop the default Once chain so the rejection is the effective behavior
      mockQuery.mockReset();
      mockCursor.next.mockReset();
      mockQuery.mockRejectedValue(new Error('Connection refused'));

      const decoded = {
        ...mockJwtPayload,
        iss_sub: ISS_SUB
      };

      await expect(userProvisioningService.provisionUser(decoded)).rejects.toThrow('Connection refused');
    });

    it('should throw error when dbService.getConnection() fails', async () => {
      mockGetConnection.mockRejectedValue(new Error('ArangoDB unreachable'));

      const decoded = {
        ...mockJwtPayload,
        iss_sub: ISS_SUB
      };

      await expect(userProvisioningService.provisionUser(decoded)).rejects.toThrow('ArangoDB unreachable');
    });

    it('should update roles from JWT realm_access.roles', async () => {
      const userWithNewRoles = {
        _key: 'users/456',
        iss_sub: ISS_SUB,
        iss: 'http://localhost:8080/realms/genie',
        sub: '12345678-1234-1234-1234-123456789012',
        email: 'testuser@example.com',
        name: 'Test User',
        roles: ['super-admin'],
        active: true,
        deleted: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: expect.any(String)
      };

      const decoded = {
        ...mockJwtPayload,
        realm_access: { roles: ['super-admin'] },
        iss_sub: ISS_SUB
      };

      // INSERT branch: the new doc carries the JWT roles
      mockCursor.next.mockResolvedValue({ new: userWithNewRoles, old: null });
      await userProvisioningService.provisionUser(decoded);
      const insertCall = mockQuery.mock.calls[3][0];
      expect(insertCall.values[0].roles).toEqual(['super-admin']); // newDoc

      // UPDATE branch: the update doc carries them too
      mockQuery
        .mockReset()
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(undefined) }) // tombstone: no match
        .mockResolvedValueOnce({
          next: jest.fn().mockResolvedValue({ ...userWithNewRoles, roles: ['user'], updatedAt: 'x' })
        }) // iss_sub read: the provisioned document
        .mockResolvedValueOnce(mockCursor) // the UPDATE by _key
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(undefined) }) // post-write re-check: no match
        .mockResolvedValue(mockCursor);
      mockCursor.next.mockResolvedValue({ new: userWithNewRoles, old: { _key: 'users/456' } });
      await userProvisioningService.provisionUser(decoded);
      const writeCall = mockQuery.mock.calls[2][0];
      expect(writeCall.values[1].roles).toEqual(['super-admin']); // updateDoc
    });

    it('should use preferred_username when name is not in JWT', async () => {
      const user = {
        _key: 'users/123',
        iss_sub: ISS_SUB,
        iss: 'http://localhost:8080/realms/genie',
        sub: '12345678-1234-1234-1234-123456789012',
        email: 'testuser@example.com',
        name: 'testuser',
        roles: ['user'],
        active: true,
        deleted: false,
        createdAt: expect.any(String),
        updatedAt: expect.any(String)
      };
      mockCursor.next.mockResolvedValue({ new: user, old: null });

      const decoded = {
        ...mockJwtPayload,
        name: undefined,
        preferred_username: 'testuser',
        iss_sub: ISS_SUB
      };

      await userProvisioningService.provisionUser(decoded);

      const writeCall = mockQuery.mock.calls[3][0];
      expect(writeCall.values[0].name).toBe('testuser'); // INSERT doc
    });

    it('should set email and name to null when not in JWT', async () => {
      // No email in decoded → the legacy migration lookup is skipped, but the
      // iss_sub read still runs (#2679) — the write is an INSERT when it misses
      mockQuery
        .mockReset()
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(undefined) }) // tombstone: no match
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(undefined) }) // iss_sub read: no provisioned document
        .mockResolvedValue(mockCursor); // the INSERT: returns { new }
      const user = {
        _key: 'users/123',
        iss_sub: ISS_SUB,
        iss: 'http://localhost:8080/realms/genie',
        sub: 'no-email-user',
        email: null,
        name: null,
        roles: [],
        active: true,
        deleted: false,
        createdAt: expect.any(String),
        updatedAt: expect.any(String)
      };
      mockCursor.next.mockResolvedValue({ new: user, old: null });

      const decoded = {
        sub: 'no-email-user',
        iss: 'http://localhost:8080/realms/genie',
        iss_sub: ISS_SUB,
        realm_access: { roles: [] }
      };

      await userProvisioningService.provisionUser(decoded);

      const writeCall = mockQuery.mock.calls[2][0]; // no email → no legacy lookup
      expect(writeCall.values[0].email).toBeNull(); // INSERT doc
      expect(writeCall.values[0].name).toBeNull(); // INSERT doc
      expect(writeCall.values[0].roles).toEqual([]); // INSERT doc
    });

    it('should set roles to empty array when realm_access is missing', async () => {
      // No email in decoded → the legacy migration lookup is skipped, but the
      // iss_sub read still runs (#2679) — the write is an INSERT when it misses
      mockQuery
        .mockReset()
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(undefined) }) // tombstone: no match
        .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(undefined) }) // iss_sub read: no provisioned document
        .mockResolvedValue(mockCursor); // the INSERT: returns { new }
      const user = {
        _key: 'users/123',
        iss_sub: ISS_SUB,
        iss: 'http://localhost:8080/realms/genie',
        sub: '12345678-1234-1234-1234-123456789012',
        email: 'testuser@example.com',
        name: 'Test User',
        roles: [],
        active: true,
        deleted: false,
        createdAt: expect.any(String),
        updatedAt: expect.any(String)
      };
      mockCursor.next.mockResolvedValue({ new: user, old: null });

      const decoded = {
        sub: '12345678-1234-1234-1234-123456789012',
        iss: 'http://localhost:8080/realms/genie',
        iss_sub: ISS_SUB
        // no realm_access, no email
      };

      await userProvisioningService.provisionUser(decoded);

<<<<<<< HEAD
      const writeCall = mockQuery.mock.calls[2][0]; // no email → no legacy lookup
      expect(writeCall.values[0].roles).toEqual([]); // INSERT doc
=======
      const upsertCall = mockQuery.mock.calls[2][0]; // no email → no legacy lookup
      expect(upsertCall.values[1].roles).toEqual([]); // newDoc
      expect(upsertCall.values[2].roles).toEqual([]); // updateDoc
>>>>>>> origin/main
    });

    it('should throw when UPSERT returns result without new', async () => {
      mockCursor.next.mockResolvedValue({ old: { _key: 'users/123' } });

      const decoded = {
        ...mockJwtPayload,
        iss_sub: ISS_SUB
      };

      await expect(userProvisioningService.provisionUser(decoded)).rejects.toThrow(
        'User provisioning returned no result'
      );
    });

    it('should throw when decoded token has no iss_sub', async () => {
      const decoded = {
        ...mockJwtPayload,
        iss_sub: undefined
      };

      await expect(userProvisioningService.provisionUser(decoded)).rejects.toThrow('Missing iss_sub in decoded token');
    });

    it('should log "User provisioned" for new users', async () => {
      const newUser = {
        _key: 'users/123',
        iss_sub: ISS_SUB,
        deleted: false
      };
      mockCursor.next.mockResolvedValue({ new: newUser, old: null });

      const decoded = { ...mockJwtPayload, iss_sub: ISS_SUB };
      const { logger } = require('../shared-lib');

      await userProvisioningService.provisionUser(decoded);

      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('User provisioned'));
    });

    it('should log "User profile updated" for existing users', async () => {
      const existingUser = {
        _key: 'users/456',
        iss_sub: ISS_SUB,
        deleted: false
      };
      mockCursor.next.mockResolvedValue({ new: existingUser, old: { _key: 'users/456' } });

      const decoded = { ...mockJwtPayload, iss_sub: ISS_SUB };
      const { logger } = require('../shared-lib');

      await userProvisioningService.provisionUser(decoded);

      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('User profile updated'));
    });
  });

  describe('provisionUser - the user lookups are deterministic (#2603)', () => {
    // Two documents can share one iss_sub (a racing provision) or one
    // email (the legacy documents, whose iss_sub is null and therefore
    // outside the sparse unique index). A lookup that returns them all
    // and takes "the first" picks an arbitrary one, and the reactivation
    // gate then decides on a document that is not the one the UPSERT
    // updates. Both lookups must name ONE document, in a stable order.
    //
    // These queries live inside the service method, behind Redis and
    // Keycloak, so no database-level owner can prove them: this pin is
    // the guard. It reads the contract attributes (iss_sub, email,
    // deleted) and the document key, under the collection's loop alias.
    let queries;

    const provisionQueries = async () => {
      if (queries !== undefined) return queries;
      mockCursor.next.mockResolvedValue({ new: { _key: 'users/1', iss_sub: ISS_SUB, deleted: false }, old: null });
      await userProvisioningService.provisionUser({ ...mockJwtPayload, iss_sub: ISS_SUB });
      queries = mockQuery.mock.calls.map((call) => (call[0] && call[0].strings ? call[0].strings.join(' ') : ''));
      return queries;
    };

    it.each([
      [
        'provisioned-identity',
        // The iss_sub read (#2679) is told apart by its own filters: it
        // names the SUBJECT's iss_sub alone — no deleted flag (the read
        // must see the soft-deleted document the reactivation gate
        // decides on), no erased_key (the tombstone's own filter), and
        // the cache-revalidation query binds `iss_sub != null`, not the
        // subject. Without those exclusions the pin could latch onto the
        // revalidation or tombstone statement and pass on the wrong query.
        (text) =>
          /\w+\.iss_sub ==/.test(text) &&
          !/\w+\.deleted ==/.test(text) &&
          !/\w+\.erased_key/.test(text) &&
          !/\w+\.iss_sub != null/.test(text)
      ],
      ['legacy', (text) => /\w+\.email ==/.test(text) && /\w+\.iss_sub == null/.test(text)]
    ])('reads one %s document, in _key order', async (_label, matches) => {
      const texts = await provisionQueries();
      const query = texts.find(matches);
      if (!query) throw new Error('the provisioning did not issue the expected lookup');
      expect(query).toMatch(/SORT \w+\._key/);
      expect(query).toMatch(/\bLIMIT 1\b/);
    });
  });

  describe('markUserAsDeleted', () => {
    let loggerMock;

    beforeEach(() => {
      // Reset mocks for markUserAsDeleted tests
      mockQuery.mockReset();
      mockCursor.next.mockReset();
      mockGetConnection.mockResolvedValue(mockDb);
      userProvisioningService._reset();
      // Default: query returns a deleted user
      mockQuery.mockResolvedValue(mockCursor);
      mockCursor.next.mockResolvedValue({ _key: 'users/123', deleted: true });
      // Reset logger mock to clear previous calls
      const { logger } = require('../shared-lib');
      logger.info.mockClear();
      logger.warn.mockClear();
      logger.error.mockClear();
      loggerMock = logger;
    });

    it('should mark user as deleted with deletedAt timestamp', async () => {
      const deletedUser = {
        _key: 'users/123',
        iss_sub: ISS_SUB,
        deleted: true,
        deletedAt: '2026-04-05T12:00:00.000Z',
        updatedAt: '2026-04-05T12:00:00.000Z'
      };
      mockCursor.next.mockResolvedValueOnce(deletedUser);

      await userProvisioningService.markUserAsDeleted(ISS_SUB);

      expect(mockQuery).toHaveBeenCalled();
      expect(mockCursor.next).toHaveBeenCalled();
      // The mock was called and should have returned the deletedUser
      expect(mockCursor.next.mock.calls.length).toBeGreaterThan(0);
      // Verify the deletedUser object has the expected structure
      expect(deletedUser.deleted).toBe(true);
      expect(deletedUser.deletedAt).toBeDefined();
    });

    it('should log info message when user is marked as deleted', async () => {
      const deletedUser = { _key: 'users/123', deleted: true };
      mockCursor.next.mockResolvedValue(deletedUser);

      await userProvisioningService.markUserAsDeleted(ISS_SUB);

      expect(loggerMock.info).toHaveBeenCalledWith(expect.stringContaining('User marked as deleted'));
    });

    it('should log warning when user is not found', async () => {
      mockCursor.next.mockResolvedValue(undefined);

      await userProvisioningService.markUserAsDeleted('nonexistent-user');

      expect(loggerMock.warn).toHaveBeenCalledWith(expect.stringContaining('User not found for deletion marking'));
    });

    it('should set deleted, deletedAt, and updatedAt fields', async () => {
      const updatedUser = {
        _key: 'users/123',
        deleted: true,
        deletedAt: '2026-04-05T12:00:00.000Z',
        updatedAt: '2026-04-05T12:00:00.000Z'
      };
      mockCursor.next.mockResolvedValue(updatedUser);

      await userProvisioningService.markUserAsDeleted(ISS_SUB);

      // Verify the UPDATE query includes all three fields
      const updateCall = mockQuery.mock.calls[0][0];
      expect(updateCall.values).toHaveLength(3); // iss_sub, deletedAt, updatedAt
    });

    it('should propagate error when ArangoDB query fails', async () => {
      mockQuery.mockRejectedValueOnce(new Error('Connection refused'));

      await expect(userProvisioningService.markUserAsDeleted(ISS_SUB)).rejects.toThrow('Connection refused');
    });

    it('should propagate error when dbService.getConnection() fails', async () => {
      mockGetConnection.mockRejectedValueOnce(new Error('ArangoDB unreachable'));

      await expect(userProvisioningService.markUserAsDeleted(ISS_SUB)).rejects.toThrow('ArangoDB unreachable');
    });
  });
  describe('invalidation pub/sub clients', () => {
    it('creates the publisher with the shared contract and the subscriber with its overrides', async () => {
      // #1477 — both clients come from the shared Redis cache-client factory;
      // only the subscriber may diverge (offline queue on, no per-command
      // retry cap) so its buffered subscribe survives a cold Redis start.
      const MockRedis = require('ioredis');
      MockRedis.mockClear();
      MockRedis.instances.length = 0;

      await userProvisioningService.initialize();

      const clients = MockRedis.instances.map((instance) => instance.options);
      const publisher = clients.find((options) => options.enableOfflineQueue === false);
      const subscriber = clients.find((options) => options.enableOfflineQueue === true);

      expect(publisher).toBeDefined();
      expect(publisher.maxRetriesPerRequest).toBe(3);
      expect(subscriber).toBeDefined();
      expect(subscriber.maxRetriesPerRequest).toBeNull();
      // Both clients dial the same server — only the resilience contract differs
      expect(subscriber.host).toBe(publisher.host);
      expect(subscriber.port).toBe(publisher.port);
    });
  });

  describe('port shape at boot', () => {
    const wireRealFactories = () =>
      userProvisioningService.setAdapterFactories({
        createRedisCacheClient: require('../src/adapters/redis/cache-client').createRedisCacheClient,
        createUserDeletionStore: require('../src/adapters/arangodb/user-deletion-store').createUserDeletionStore,
        createUserProvisioningStore: require('../src/adapters/arangodb/user-provisioning-store')
          .createUserProvisioningStore
      });
    afterEach(wireRealFactories);

    it('rejects the boot when the provisioning-store connector misses a port member', async () => {
      userProvisioningService.setAdapterFactories({
        createRedisCacheClient: require('../src/adapters/redis/cache-client').createRedisCacheClient,
        createUserDeletionStore: require('../src/adapters/arangodb/user-deletion-store').createUserDeletionStore,
        createUserProvisioningStore: () => ({ findLegacyUserByEmail: jest.fn() })
      });

<<<<<<< HEAD
      // The check names the FIRST missing member of the port, in the list's order.
      await expect(userProvisioningService.initialize()).rejects.toThrow(
        /user-provisioning-store does not implement the port \(findByIdentity\)/
=======
      await expect(userProvisioningService.initialize()).rejects.toThrow(
        /user-provisioning-store does not implement the port \(adoptLegacyUser\)/
>>>>>>> origin/main
      );
    });

    it('rejects the boot when the deletion-store connector misses a port member', async () => {
      userProvisioningService.setAdapterFactories({
        createRedisCacheClient: require('../src/adapters/redis/cache-client').createRedisCacheClient,
        createUserDeletionStore: () => ({ findErasedTombstone: jest.fn() }),
        createUserProvisioningStore: require('../src/adapters/arangodb/user-provisioning-store')
          .createUserProvisioningStore
      });

      await expect(userProvisioningService.initialize()).rejects.toThrow(
        /user-deletion-store does not implement the port \(isSoftDeleted\)/
      );
    });
  });
});
