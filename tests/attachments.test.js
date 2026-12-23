import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, writeFile, unlink, symlink, readdir, rename} from 'node:fs/promises';
import {join} from 'node:path';
import {storageFixture} from './action-adapter.js';
import {attachmentMarkdown, attachmentFiles} from '../web/attachments.js';
import {renderMarkdown} from '../web/core.js';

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

test('only relative, in-workspace attachment references can become local controls', () => {
  const notePath = '项目/设计.md', file = 'a'.repeat(64) + '.png';
  const image = attachmentMarkdown(notePath, {file, name:'[x](a)\n<danger> | `text`.png'});
  assert.equal(image, '![_x_(a)_<danger> _ _text_.png](../Attachments/' + file + ')');
  assert.match(renderMarkdown(image, {notePath}), /data-image.*&lt;danger&gt;/);
  assert.doesNotMatch(renderMarkdown(image), /data-attachment/);
  assert.doesNotMatch(renderMarkdown('`'+image+'`\n~~~\n'+image+'\n~~~',{notePath}), /data-attachment/);
  assert.throws(() => attachmentMarkdown(notePath, {name:'x', file:'../' + file}));
  assert.throws(() => attachmentMarkdown('../note.md', {name:'x', file}));
  for (const path of ['Attachments/', '/Attachments/', '../../Attachments/', '../Attachments/%2e%2e/', '../LocalNotesData/', '../Credentials/', 'file:///']) {
    assert.doesNotMatch(renderMarkdown('![x]('+path+file+')', {notePath}), /data-attachment|<img/);
  }
  const url = 'https://example.org/Attachments/'+file;
  assert.match(renderMarkdown('[web]('+url+')', {notePath}), /<a href="https:/);
  assert.deepEqual(attachmentFiles({clipboardData:{files:[],types:['text/uri-list']}}), []);
});

test('moving across directories preserves exact non-attachment text and resolves the same copies', mac, async t => {
  const store = await storageFixture();
  t.after(() => store.close());
  const {workspaceId} = await store.adapter('workspace');
  const image = await store.adapter('attachmentImport', {workspaceId, name:'screen.png', base64:png.toString('base64')});
  const first = 'reference.md', second = '归档/设计/说明.md';
  const original = attachmentMarkdown(first, {name:'截图.png', ...image});
  const moved = attachmentMarkdown(second, {name:'截图.png', ...image});
  const example = ['~~~md', original, '~~~', '`'+original+'`', '[web](https://example.org/Attachments/'+image.file+')'].join('\r\n');
  const text = link => '# 标题\r\n\r\n图 '+link+' '+link+'\r\n'+example+'\r\n'+link+'\n';
  const move = (path,target,expected) => store.adapter('move',{workspaceId,path,target,expected});
  await writeFile(join(store.root, first), text(original));
  await move(first, second, text(original));
  assert.equal(await readFile(join(store.root,second),'utf8'),text(moved));
  await assert.rejects(readFile(join(store.root,first)), {code:'ENOENT'});
  assert.deepEqual(await readFile(join(store.root,'归档/设计',moved.split('](')[1].slice(0,-1))),png);
  await writeFile(join(store.root,first),'occupied');
  await assert.rejects(move(second, first, text(moved)));
  assert.equal(await readFile(join(store.root,first),'utf8'),'occupied');
  await unlink(join(store.root,first));
  await assert.rejects(move(second,first,text(moved)+'edited'), /CONFLICT/);
  assert.equal(await readFile(join(store.root,second),'utf8'),text(moved));
  await move(second,first,text(moved));
  assert.equal(await readFile(join(store.root,first),'utf8'),text(original));
});

test('a move rebases exactly the links the reader recognizes around Markdown escapes', mac, async t => {
  const store = await storageFixture();
  t.after(() => store.close());
  const {workspaceId} = await store.adapter('workspace');
  const {file} = await store.adapter('attachmentImport', {workspaceId, name:'screen.png', base64:png.toString('base64')});
  const root = 'reference.md', nested = 'Folder/reference.md', original = 'Attachments/' + file;
  const source = target => [
    '# Escapes',
    '![tab\\]1](' + target + ')',
    '\\[example](' + original + ')',
    // Two backslashes escape each other. The third escapes the opening bracket.
    '\\\\[active](' + target + ') \\\\\\[literal](' + original + ')',
    '**![图\\[2\\]](' + target + ')** and *[file](' + target + ')*',
    '`![code](' + original + ')` [web](https://example.org/' + original + ')',
    '\\`![after escaped tick](' + target + ')\\`',
    ''
  ].join('\r\n');
  async function verify(path, target) {
    const text = await readFile(join(store.root, path), 'utf8');
    assert.equal(text, source(target));
    const html = renderMarkdown(text, {notePath:path});
    assert.match(html, /打开附件：tab\]1/);
    assert.equal(html.match(/data-attachment=/g)?.length, 5);
    assert.equal(html.match(/data-image/g)?.length, 3);
    assert.deepEqual(await readFile(join(store.root, path, '..', target)), png);
    return text;
  }
  await writeFile(join(store.root, root), source(original));
  const before = await verify(root, original);
  await store.adapter('move', {workspaceId, path:root, target:nested, expected:before});
  const after = await verify(nested, '../' + original);
  await store.adapter('move', {workspaceId, path:nested, target:root, expected:after});
  assert.equal(await verify(root, original), before);
});

test('moving a Note preserves every fence and line ending and rebases the live link', mac, async t => {
  const store = await storageFixture();
  t.after(() => store.close());
  const {workspaceId} = await store.adapter('workspace');
  const {file} = await store.adapter('attachmentImport', {workspaceId, name:'screen.png', base64:png.toString('base64')});
  const root = 'reference.md', nested = 'Archive/reference.md';
  for (const [open, close] of [['\r', '\r'], ['\n', '\r'], ['\r\n', '\r\n'], ['\n', '\n']]) {
    const example = '# T' + open + open + '~~~' + open + '[example](Attachments/' + file + ')' + open + '~~~' + close;
    const body = prefix => example + '[live](' + prefix + 'Attachments/' + file + ')\r\n';
    await writeFile(join(store.root, root), body(''));
    await store.adapter('move', {workspaceId, path:root, target:nested, expected:body('')});
    const moved = await readFile(join(store.root, nested), 'utf8');
    assert.equal(moved, body('../'));
    assert.equal(renderMarkdown(moved, {notePath:nested}).match(/data-attachment=/g)?.length, 1);
    await store.adapter('move', {workspaceId, path:nested, target:root, expected:moved});
    assert.equal(await readFile(join(store.root, root), 'utf8'), body(''));
  }
});
