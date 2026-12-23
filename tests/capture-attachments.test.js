import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, readdir, rename, symlink, unlink, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {attachmentMarkdown} from '../web/attachments.js';
import {captureReader, createCapture, newCapturePath, recoverCaptureDraft} from '../web/task-drafts.js';
import {storageFixture} from './action-adapter.js';
import {documentFixture, screenshot} from './capture-fixtures.js';

const mac = {skip:process.platform !== 'darwin'};
const payload = ({name, bytes}) => ({name, base64:bytes.toString('base64')});

async function fixture(t) {
  const store = await storageFixture();
  t.after(() => store.close());
  const {root, privateRoot, adapter} = store;
  const {workspaceId} = await adapter('workspace');
  const a = newCapturePath(), b = newCapturePath();
  const stage = async (path, file) => {
    const {file:leaf} = await adapter('captureStage', {workspaceId, path, ...payload(file)});
    return leaf;
  };
  const discard = path => adapter('captureDiscard', {workspaceId, path});
  const request = async (cmd, args) => {
    if (cmd === 'read') return {text:await readFile(join(root, args.path), 'utf8')};
    return adapter(cmd, args);
  };
  return {store, root, privateRoot, workspaceId, adapter, a, b, stage, discard, request};
}

function draft(path, file, name) {
  return {'capture-title':'', 'capture-path':path, 'capture-files':file,
    'capture-body':attachmentMarkdown(path, {file, name})};
}

test('a fresh storage process can save only B after same-name source replacement, without exposing A', mac, async t => {
  const {store, root, workspaceId, a, b, stage} = await fixture(t);
  const before = await readdir(root, {recursive:true});
  const first = documentFixture('A'), second = documentFixture('B');
  const source = join(dirname(root), first.name);
  const insert = async (path, file) => {
    await writeFile(source, file.bytes);
    return stage(path, {...file, bytes:await readFile(source)});
  };
  const one = await insert(a, first), two = await insert(b, second);
  assert.notEqual(one, two);
  await unlink(source);
  const fresh = store.connect();
  t.after(() => fresh.close());
  assert.deepEqual(await readdir(root, {recursive:true}), before);
  await createCapture(draft(b, two, second.name), workspaceId, fresh.adapter);
  assert.deepEqual(await readdir(join(root, 'Attachments')), [two]);
  assert.deepEqual(await readFile(join(root, 'Attachments', two)), second.bytes);
  assert.deepEqual(await readdir(join(root, 'Notes')), [b.split('/').at(-1)]);
  await createCapture(draft(a, one, first.name), workspaceId, fresh.adapter);
  assert.deepEqual(await readFile(join(root, 'Attachments', one)), first.bytes);
});

test('discarding B twice, then A, keeps a previously saved Note and its identical shared copy intact', mac, async t => {
  const {root, workspaceId, adapter, a, b, stage, discard} = await fixture(t);
  const {file} = await adapter('attachmentImport', {workspaceId, ...payload(screenshot)});
  const note = attachmentMarkdown('shared.md', {name:screenshot.name, file});
  await writeFile(join(root, 'shared.md'), note);
  assert.equal(await stage(a, screenshot), file);
  assert.equal(await stage(b, screenshot), file);
  const preview = path => adapter('capturePreview', {workspaceId, path, file});
  await discard(b);
  await discard(b);
  await assert.rejects(preview(b));
  assert.equal((await preview(a)).base64, payload(screenshot).base64);
  await discard(a);
  await assert.rejects(preview(a));
  assert.equal(await readFile(join(root, 'shared.md'), 'utf8'), note);
  assert.deepEqual(await readFile(join(root, 'Attachments', file)), screenshot.bytes);
});

test('a failed batch rolls back only new copies and never publishes a removed link', mac, async t => {
  const {root, workspaceId, adapter, a, b, stage, request} = await fixture(t);
  const {file:shared} = await adapter('attachmentImport', {workspaceId, ...payload(screenshot)});
  assert.equal(await stage(a, screenshot), shared);
  const image = await stage(b, screenshot);
  const pdf = await stage(b, documentFixture());
  const other = await stage(a, documentFixture('private'));
  const value = draft(b, image, screenshot.name);
  value['capture-files'] = [image,pdf,other].join(',');
  const first = value['capture-body'] + '\n' + attachmentMarkdown(b, {name:'B.pdf', file:pdf});
  value['capture-body'] = first + '\n' + attachmentMarkdown(b, {name:'A.pdf', file:other});
  await assert.rejects(createCapture(value, workspaceId, request));
  assert.deepEqual(await readdir(join(root, 'Attachments')), [shared]);
  assert.deepEqual(await readFile(join(root, 'Attachments', shared)), screenshot.bytes);
  assert.deepEqual(await readdir(join(root, 'Notes')), []);
  value['capture-body'] = first;
  await createCapture(value, workspaceId, request);
  assert.deepEqual((await readdir(join(root, 'Attachments'))).sort(), [image,pdf].sort());
  assert.deepEqual(await readFile(join(root, 'Attachments', pdf)), documentFixture().bytes);
});

for (const file of [screenshot, documentFixture()]) {
  test(`${file.type} alone survives a failed write, lost reply and repeated submission with one verified Note`, mac, async t => {
    const {root, workspaceId, b, stage, request} = await fixture(t);
    const leaf = await stage(b, file);
    const value = draft(b, leaf, file.name);
    const dir = join(root, 'Notes');
    await writeFile(dir, 'occupied');
    await assert.rejects(createCapture(value, workspaceId, request));
    assert.equal(await readFile(dir, 'utf8'), 'occupied');
    await assert.rejects(readdir(join(root, 'Attachments')), {code:'ENOENT'});
    await unlink(dir);
    await createCapture(value, workspaceId, async (cmd, args) => {
      const result = await request(cmd, args);
      if (cmd === 'captureCreate') throw Error('Lost acknowledgement');
      return result;
    });
    await createCapture(value, workspaceId, request);
    assert.deepEqual(await readdir(dir), [b.split('/').at(-1)]);
    assert.equal(await readFile(join(root, b), 'utf8'), '# 无标题\n\n' + value['capture-body']);
    const copy = join(root, 'Attachments', leaf);
    assert.deepEqual(await readFile(copy), file.bytes);
    await writeFile(copy, 'changed');
    const read = captureReader(workspaceId, request);
    assert.deepEqual(await recoverCaptureDraft(value, read), value);
    await assert.rejects(createCapture(value, workspaceId, request));
    assert.equal(await readFile(copy, 'utf8'), 'changed');
  });
}

test('workspace changes, symlinks, path traversal and failed private writes cannot redirect or erase drafts', mac, async t => {
  const {root, privateRoot, workspaceId, adapter, a, b, stage, discard} = await fixture(t);
  const pending = join(privateRoot, 'PendingCaptures');
  const before = await readdir(root, {recursive:true});
  await symlink(root, pending);
  await assert.rejects(stage(a, screenshot));
  await assert.rejects(discard(a));
  await unlink(pending);
  for (const path of ['../bad.md', a+'\n', a.replace('Notes/', 'Other/'), 'Notes/note-bad.md']) {
    await assert.rejects(stage(path, screenshot));
  }
  const file = await stage(a, screenshot);
  await assert.rejects(adapter('captureDiscard', {workspaceId:'other', path:a}));
  await assert.rejects(adapter('capturePreview', {workspaceId, path:b, file}));
  await rename(pending, pending + '.saved');
  await writeFile(pending, 'blocked');
  await assert.rejects(stage(b, screenshot));
  await unlink(pending);
  await rename(pending + '.saved', pending);
  assert.equal((await adapter('capturePreview', {workspaceId, path:a, file})).base64, payload(screenshot).base64);
  assert.deepEqual(await readdir(root, {recursive:true}), before);
  const folder = join(pending, (await readdir(pending))[0]);
  await rename(folder, folder + '.saved');
  await symlink(root, folder);
  await assert.rejects(discard(a));
  assert.deepEqual(await readdir(root, {recursive:true}), before);
});
