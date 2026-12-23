import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, writeFile, unlink, symlink, mkdir, readdir, rename} from 'node:fs/promises';
import {join} from 'node:path';
import {storageFixture} from './action-adapter.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const mac = {skip: process.platform !== 'darwin'};

test('attachment copies survive source replacement, restart, same names and lost receipts', mac, async t => {
  const store = await storageFixture();
  t.after(() => store.close());
  const {workspaceId} = await store.adapter('workspace');
  const source = join(store.privateRoot, 'same.pdf');
  const copy = async () => store.adapter('attachmentImport', {workspaceId, name:'same.pdf', base64:await readFile(source, 'base64')});
  const a = Buffer.from('%PDF-1.7\nfirst\n%%EOF'), b = Buffer.from('%PDF-1.7\nsecond\n%%EOF');
  await writeFile(source, a);
  const first = await copy();
  assert.deepEqual(await copy(), first);
  await writeFile(source, b);
  const second = await copy();
  await unlink(source);
  assert.notEqual(first.file, second.file);
  const dir = join(store.root, 'Attachments');
  assert.deepEqual((await readdir(dir)).sort(), [first.file, second.file].sort());
  assert.deepEqual(await readFile(join(dir, first.file)), a);
  assert.deepEqual(await readFile(join(dir, second.file)), b);
  const image = await store.adapter('attachmentImport', {workspaceId, name:'screen.png', base64:png.toString('base64')});
  const fresh = store.connect();
  t.after(() => fresh.close());
  assert.deepEqual(await fresh.adapter('attachmentRead', {workspaceId, ...image}), {base64:png.toString('base64'), mime:'image/png'});
  await assert.rejects(fresh.adapter('attachmentRead', {workspaceId, ...first}));
});

test('attachment writes fail closed on workspace, symlink, path and byte mismatches and can retry', mac, async t => {
  const store = await storageFixture();
  t.after(() => store.close());
  const {workspaceId} = await store.adapter('workspace');
  const request = {workspaceId, name:'screen.png', base64:png.toString('base64')};
  const save = patch => store.adapter('attachmentImport', {...request, ...patch});
  const read = file => store.adapter('attachmentRead', {workspaceId, file});
  const dir = join(store.root, 'Attachments');
  await symlink(store.privateRoot, dir);
  await assert.rejects(save());
  assert.deepEqual(await readdir(store.privateRoot), []);
  await unlink(dir);
  for (const patch of [{workspaceId:'other'}, {name:'../note.png'}, {name:'file.app'}, {base64:'broken'}, {base64:''}]) {
    await assert.rejects(save(patch));
  }
  const {file} = await save();
  const dest = join(dir, file);
  for (const name of ['../reference.md', '/tmp/' + file, file+'\n', 'credentials/'+file, 'x.png']) await assert.rejects(read(name));
  await writeFile(dest, 'damaged');
  await assert.rejects(save());
  await assert.rejects(read(file));
  assert.equal(await readFile(dest,'utf8'), 'damaged');
  await rename(dest, join(store.privateRoot, 'damaged'));
  await symlink(join(store.privateRoot, 'damaged'), dest);
  await assert.rejects(save());
  await assert.rejects(read(file));
  await unlink(dest);
  assert.deepEqual(await save(), {file});
  assert.deepEqual(await readFile(dest), png);
});
