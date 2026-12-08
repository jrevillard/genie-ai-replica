// Unit test of the local-fs file-store adapter with the REAL path sanitizer:
// the traversal rejection on both the user key and the file name is the
// contract the service's mock-a-passthrough suite cannot see.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createFileStore } = require('../../src/adapters/local-fs/file-store');

describe('adapters/local-fs file-store', () => {
  let dir;
  let store;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bff-filestore-'));
    store = createFileStore({ uploadDir: dir });
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('writes under the user directory and returns the storage key', async () => {
    const { key, createdDir } = await store.write('user-1', 'avatar.png', Buffer.from('x'));
    expect(key).toBe('user-1/avatar.png');
    expect(createdDir).toBe(true);
    expect(fs.existsSync(path.join(dir, 'user-1', 'avatar.png'))).toBe(true);
  });

  it('reports createdDir false the second time', async () => {
    await store.write('user-1', 'a.png', Buffer.from('x'));
    const { createdDir } = await store.write('user-1', 'b.png', Buffer.from('y'));
    expect(createdDir).toBe(false);
  });

  it.each([
    ['user key', '../escape', 'x.png'],
    ['file name', 'user-1', '../escape.png']
  ])('refuses traversal in the %s', async (_label, userKey, fileName) => {
    await expect(store.write(userKey, fileName, Buffer.from('x'))).rejects.toThrow(/Path traversal/);
  });

  it('reads a source path as given', async () => {
    const source = path.join(dir, 'source.bin');
    fs.writeFileSync(source, 'content');
    await expect(store.read(source)).resolves.toEqual(Buffer.from('content'));
  });

  it('removes the user files and reports it', async () => {
    await store.write('user-1', 'a.png', Buffer.from('x'));
    await expect(store.removeUserFiles('user-1')).resolves.toEqual({ removed: true });
    await expect(store.removeUserFiles('user-1')).resolves.toEqual({ removed: false });
  });
});
