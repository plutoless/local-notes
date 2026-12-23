import {openFullWorkspace} from './packaged-page.js';
import assert from 'node:assert/strict';
import {access, mkdir, mkdtemp, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright';
import {ActionRepository} from '../web/actions.js';
import {storageFixture} from './action-adapter.js';
import {closeNoteInfo, moveNote, showReaderDetails} from './form-journeys.js';

const a = await storageFixture(), b = await storageFixture();
const original = 'reference.md', renamed = 'renamed.md';
const titleA = 'A sample favorite', titleB = 'B independent note';
const legacy = '[ "reference.md" ]';
const evidence = process.env.FAVORITES_EVIDENCE_DIR;
if (evidence) await mkdir(evidence, {recursive: true});
const profile = await mkdtemp(join(tmpdir(), 'localnotes-favorites-'));
const manifest = JSON.parse(await readFile('build/web/asset-manifest.json', 'utf8'));
let active = a, context, page;
const errors = [];
let pickerGate, moveGate, repairGate, interruptedMove, holdRepair = false;

// Delay only the host reply. The filesystem move itself has already committed.
function replyGate() {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  return {
    async untilStarted() {
      const timeout = delay(15000, false, {ref: false});
      assert.ok(await Promise.race([started.promise, timeout]), 'host request must start');
    },
    release: release.resolve,
    wait() {
      started.resolve(true);
      return release.promise;
    }
  };
}

async function start(seedLegacy = false) {
  context = await chromium.launchPersistentContext(profile, {headless: true, executablePath: process.env.CHROME_PATH});
  page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  await page.exposeFunction('bridge', async request => {
    try {
      if (request.cmd === 'choose') {
        if (pickerGate) await pickerGate.wait();
        active = active === a ? b : a;
        return {};
      }
      const fixture = active;
      if (request.cmd === 'workspace' && holdRepair) {
        holdRepair = false;
        const reply = await fixture.adapter('workspace');
        await repairGate.wait();
        return reply;
      }
      if (request.cmd === 'read' || request.cmd === 'move') {
        assert.equal(request.workspaceId, (await fixture.adapter('workspace')).workspaceId);
        const source = join(fixture.root, request.path);
        const text = await readFile(source, 'utf8');
        if (request.cmd === 'read') return {text};
        if (interruptedMove) { await interruptedMove.wait(); throw Error('Move interrupted'); }
        if (text !== request.expected) throw Error('CONFLICT');
        const target = join(fixture.root, request.target);
        try { await access(target); throw Error('Destination exists'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        await rename(source, target);
        if (moveGate) await moveGate.wait();
        if (repairGate) holdRepair = true;
        return {};
      }
      return await fixture.adapter(request.cmd, request);
    } catch (error) { return {error: error.message}; }
  });
  await page.addInitScript(({seedLegacy, legacy}) => {
    if (seedLegacy) localStorage.setItem('stars', legacy);
    window.NotesNative = {request: async message => {
      const request = JSON.parse(message);
      window.nativeReply(request.id, await window.bridge(request));
    }};
  }, {seedLegacy, legacy});
  await page.route('https://notes.test/**', async route => {
    const name = new URL(route.request().url()).pathname.slice(1) || 'index.html';
    if (!Object.hasOwn(manifest, name)) return route.abort();
    await route.fulfill({body: await readFile(join('build/web', name)), contentType: manifest[name]});
  });
  await openFullWorkspace(page);
  await page.getByRole('heading', {name: '今天', exact: true, level: 2}).waitFor();
}

async function library(title) {
  await page.locator('[data-view=notes]').click();
  await page.getByRole('heading', {name: title, exact: true}).waitFor();
}

async function openPicker() {
  if (!await page.locator('#choose').isVisible()) await page.locator('.directory-details summary').click();
  await page.locator('#choose').click();
}

async function choose(title) {
  await openPicker();
  await page.waitForFunction(title => {
    const matches = [...document.querySelectorAll('#items .card h3')].filter(heading => heading.textContent === title);
    return matches.length === 1
      && !document.querySelector('#library-progress').textContent;
  }, title);
}

async function favorites(expected) {
  await page.locator('[data-view=favorites]').click();
  await page.waitForFunction(() => document.querySelector('#view-title').textContent === '收藏'
    && document.querySelector('#library-page').textContent.startsWith('已索引')
    && !document.querySelector('#library-progress').textContent);
  const rows = await page.locator('#items .card').evaluateAll(nodes =>
    nodes.map(node => [node.dataset.path, node.querySelector('h3').textContent]));
  assert.deepEqual(rows, expected);
  if (!expected.length) await page.getByText('还没有收藏的笔记。打开笔记，在「笔记信息与整理」中收藏。', {exact: true}).waitFor();
}

async function star(title, path, {expectedStarred, toggle = false, expectedRepair}) {
  await page.locator('[data-view=notes]').click();
  await page.locator('#items .card[data-path="' + path + '"]').getByRole('heading', {name: title, exact: true}).click();
  await showReaderDetails(page);
  assert.equal(await page.locator('#file-path').textContent(), path);
  await page.locator('#note-info-open').click();
  if (expectedRepair !== undefined) assert.equal(await page.locator('#repair-links').isVisible(), expectedRepair);
  const button = page.locator('#star');
  assert.equal(await button.getAttribute('aria-pressed'), String(expectedStarred));
  if (toggle) {
    await button.click();
    assert.equal(await button.getAttribute('aria-pressed'), String(!expectedStarred));
  }
  await closeNoteInfo(page);
  await page.locator('#back').click();
  await page.locator('#editor').waitFor({state: 'hidden'});
}

async function limitStorage() {
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    const bytes = () => Object.keys(localStorage).reduce((sum, key) => sum + key.length + localStorage.getItem(key).length, 0);
    const limit = bytes();
    Storage.prototype.setItem = function (key, value) {
      const previous = this.getItem(key);
      const growth = previous === null ? key.length + value.length : value.length - previous.length;
      if (bytes() + growth > limit) throw new DOMException('Full', 'QuotaExceededError');
      return write.call(this, key, value);
    };
  });
}

async function unchangedLegacy() {
  assert.equal(await page.evaluate(() => localStorage.getItem('stars')), legacy);
}

try {
  assert.notEqual((await a.adapter('workspace')).workspaceId, (await b.adapter('workspace')).workspaceId);
  await writeFile(join(a.root, original), '# ' + titleA);
  await writeFile(join(b.root, original), '# ' + titleB);
  await start(true);
  await library(titleA);
  await favorites([]);
  await star(titleA, original, {expectedStarred: false});
  await choose(titleB);
  await favorites([]);
  await star(titleB, original, {expectedStarred: false});
  await unchangedLegacy();
  console.log('PASS both workspaces start empty and unstarred with the legacy entry intact');

  await choose(titleA);
  await star(titleA, original, {expectedStarred: false, toggle: true});
  await favorites([[original, titleA]]);
  await openPicker();
  await page.getByText('还没有收藏的笔记。打开笔记，在「笔记信息与整理」中收藏。', {exact: true}).waitFor();
  await favorites([]);
  await star(titleB, original, {expectedStarred: false, toggle: true});
  await favorites([[original, titleB]]);
  await library(titleB);
  await choose(titleA);
  await favorites([[original, titleA]]);
  console.log('PASS same-path favorites show only the title belonging to the selected workspace');

  await library(titleA);
  await choose(titleB);
  await page.getByRole('heading', {name: titleB, exact: true}).click();
  await moveNote(page, renamed);
  await page.waitForFunction(path => document.querySelector('#file-path').textContent === path, renamed);
  await page.locator('#note-task-drawer').waitFor({state: 'hidden'});
  await page.locator('#back').click();
  await favorites([[renamed, titleB]]);
  await star(titleB, renamed, {expectedStarred: true, toggle: true});
  await favorites([]);
  await library(titleB);
  await choose(titleA);
  await star(titleA, original, {expectedStarred: true});
  await favorites([[original, titleA]]);
  await unchangedLegacy();
  console.log('PASS B follows its in-app rename and unstars independently; A keeps its original favorite');

  await context.close();
  await start();
  await library(titleA);
  await favorites([[original, titleA]]);
  if (evidence) await page.screenshot({path: join(evidence, 'restarted-A.png')});
  await star(titleA, original, {expectedStarred: true});
  await choose(titleB);
  await favorites([]);
  if (evidence) await page.screenshot({path: join(evidence, 'restarted-B.png')});
  await star(titleB, renamed, {expectedStarred: false});
  await unchangedLegacy();
  console.log('PASS after browser process restart with the same profile: A is starred, B stays empty, legacy bytes are unchanged');

  // A queued move must recheck its owner before reserving or moving a Favorite.
  const workspaceB = (await b.adapter('workspace')).workspaceId;
  await page.evaluate(async id => {
    const {withNoteLinkChange} = await import('/initiatives.js');
    const ready = Promise.withResolvers(), release = Promise.withResolvers();
    window.releaseLinkChange = release.resolve;
    window.linkChange = withNoteLinkChange(id, () => { ready.resolve(); return release.promise; });
    await ready.promise;
  }, workspaceB);
  pickerGate = replyGate();
  await openPicker();
  await pickerGate.untilStarted();
  await page.getByRole('heading', {name: titleB, exact: true}).click();
  await moveNote(page, 'queued.md');
  await page.locator('#note-task-status').filter({hasText: '正在保存'}).waitFor();
  pickerGate.release();
  await page.getByRole('heading', {name: titleA, exact: true}).waitFor();
  await page.evaluate(() => { window.releaseLinkChange(); return window.linkChange; });
  await page.locator('#note-task-drawer').waitFor({state: 'hidden'});
  assert.equal(await readFile(join(b.root, renamed), 'utf8'), '# ' + titleB);
  for (const fixture of [a, b]) await assert.rejects(access(join(fixture.root, 'queued.md')), {code: 'ENOENT'});
  await favorites([[original, titleA]]);
  await library(titleA);
  await choose(titleB);
  console.log('PASS switching Workspaces before a queued rename leaves both files and Favorites unchanged');

  await star(titleB, renamed, {expectedStarred: false, toggle: true, expectedRepair: false});
  pickerGate = replyGate();
  await openPicker();
  await pickerGate.untilStarted();
  await page.getByRole('heading', {name: titleB, exact: true}).click();
  moveGate = replyGate();
  await moveNote(page, original);
  await moveGate.untilStarted();
  // The next link change must observe the acknowledged move, even if its owner is now inactive.
  await page.evaluate(async id => {
    const {withNoteLinkChange} = await import('/initiatives.js');
    const {WorkspaceFavorites} = await import('/library.js');
    window.nextLinkChange = withNoteLinkChange(id, () => [...new WorkspaceFavorites(localStorage, id).paths()]);
  }, workspaceB);
  pickerGate.release();
  await page.getByRole('heading', {name: titleA, exact: true}).waitFor();
  moveGate.release();
  assert.deepEqual(await page.evaluate(() => window.nextLinkChange), [original]);
  await page.locator('#note-task-drawer').waitFor({state: 'hidden'});
  await favorites([[original, titleA]]);
  await library(titleA);
  await choose(titleB);
  await favorites([[original, titleB]]);
  await star(titleB, original, {expectedStarred: true, expectedRepair: true});
  await unchangedLegacy();
  console.log('PASS move reply delivered after switching B to A updates the B favorite at its new path');

  await page.getByRole('heading', {name: titleB, exact: true}).click();
  const actions = new ActionRepository(b.adapter);
  await actions.open();
  const {record} = await actions.save({description: 'Linked action', sources: [{path: original, quote: titleB, fingerprint: 'fixture'}]});
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith('favorites:')) throw new DOMException('Full', 'QuotaExceededError');
      return write.call(this, key, value);
    };
  });
  await moveNote(page, renamed);
  await page.waitForFunction(path => document.querySelector('#file-path').textContent === path, renamed, {timeout: 5000});
  await page.locator('#note-task-drawer').waitFor({state: 'hidden'});
  assert.equal(await readFile(join(b.root, renamed), 'utf8'), '# ' + titleB);
  const {actions: [linked]} = await actions.query({entityId: record.entityId});
  assert.equal(linked.sources[0].path, renamed);
  await showReaderDetails(page);
  await page.locator('#note-info-open').click();
  await page.locator('#star').click();
  assert.equal(await page.locator('#star').getAttribute('aria-pressed'), 'false');
  await page.locator('#star').click();
  assert.equal(await page.locator('#star').getAttribute('aria-pressed'), 'true');
  await unchangedLegacy();
  assert.deepEqual(errors, []);
  await closeNoteInfo(page);
  await page.locator('#back').click();
  const otherPending = 'Unstarred while a transfer awaits collection write';
  await writeFile(join(b.root, 'other.md'), '# ' + otherPending);
  await page.locator('#library-refresh').click();
  await page.getByRole('heading', {name: otherPending, exact: true}).click();
  await moveNote(page, 'moved-other.md');
  await page.waitForFunction(() => document.querySelector('#file-path').textContent === 'moved-other.md');
  await page.locator('#note-task-drawer').waitFor({state: 'hidden'});
  assert.equal(await readFile(join(b.root, 'moved-other.md'), 'utf8'), '# ' + otherPending);
  console.log('PASS a pending collection write preserves the favorite, repairs linked actions and allows another unstarred move');

  await page.reload();
  await star(titleB, renamed, {expectedStarred: true});
  await favorites([[renamed, titleB]]);
  await page.getByRole('heading', {name: titleB, exact: true}).click();
  await limitStorage();
  const longer = 'longer-favorite-' + 'expanded-'.repeat(12) + '.md';
  await moveNote(page, longer);
  await page.waitForFunction(path => document.querySelector('#file-path').textContent === path
    || document.querySelector('#note-location')?.getAttribute('aria-invalid') === 'true', longer);
  assert.equal(await page.locator('#file-path').textContent(), renamed);
  assert.match(await page.locator('#note-task-drawer').textContent(), /释放.*空间.*重试/);
  assert.equal(await readFile(join(b.root, renamed), 'utf8'), '# ' + titleB);
  await assert.rejects(access(join(b.root, longer)), {code: 'ENOENT'});
  await context.close();
  await start();
  await star(titleB, renamed, {expectedStarred: true});
  await favorites([[renamed, titleB]]);
  console.log('PASS rejected longer starred rename leaves the original file and favorite intact after restart');
  await page.getByRole('heading', {name: titleB, exact: true}).click();
  await limitStorage();
  const sameLengthPath = 'updated.md';
  repairGate = replyGate();
  await moveNote(page, sameLengthPath);
  await repairGate.untilStarted();
  // Inspect the actual durable collection while the acknowledged move is waiting for link repair.
  const persisted = await page.evaluate(async workspaceId => {
    const {WorkspaceFavorites} = await import('/library.js');
    return [...new WorkspaceFavorites(localStorage, workspaceId).paths()];
  }, workspaceB);
  assert.deepEqual(persisted, [sameLengthPath]);
  repairGate.release();
  repairGate = null;
  await page.waitForFunction(path => document.querySelector('#file-path').textContent === path, sameLengthPath, {timeout: 5000});
  await page.locator('#note-task-drawer').waitFor({state: 'hidden'});
  await page.locator('#back').click();
  await favorites([[sameLengthPath, titleB]]);
  assert.equal((await actions.query({entityId: record.entityId})).actions[0].sources[0].path, sameLengthPath);
  await unchangedLegacy();
  assert.deepEqual(errors, []);
  console.log('PASS after writable restart the original star recovers; a full origin permits same-length transfer and linked-action repair');

  await page.reload();
  await library(titleB);
  const actionsA = new ActionRepository(a.adapter);
  await actionsA.open();
  const {record: aLink} = await actionsA.save({description: 'A pointer', sources: [{path: sameLengthPath, quote: titleA, fingerprint: 'a'}]});
  pickerGate = replyGate();
  await openPicker();
  await pickerGate.untilStarted();
  await page.getByRole('heading', {name: titleB, exact: true}).click();
  repairGate = replyGate();
  await moveNote(page, renamed);
  await repairGate.untilStarted();
  pickerGate.release();
  await page.getByRole('heading', {name: titleA, exact: true}).waitFor();
  repairGate.release();
  await page.locator('#note-task-drawer').waitFor({state: 'hidden'});
  assert.equal((await actionsA.query({entityId: aLink.entityId})).actions[0].sources[0].path, sameLengthPath);
  await page.locator('#search').fill('A sample');
  await page.locator('#library-refresh').click();
  await page.waitForFunction(() => !document.querySelector('#library-refresh').disabled && !document.querySelector('#library-progress').textContent);
  assert.equal(await page.locator('#items .card h3').textContent(), titleA);
  await page.locator('#search').clear();
  await favorites([[original, titleA]]);
  await library(titleA);
  await choose(titleB);
  await favorites([[renamed, titleB]]);
  await page.getByRole('heading', {name: titleB, exact: true}).click();
  await showReaderDetails(page);
  await page.locator('#note-info-open').click();
  await page.locator('#repair-links').click();
  await page.waitForFunction(() => document.querySelector('#repair-links').hidden);
  assert.equal((await actions.query({entityId: record.entityId})).actions[0].sources[0].path, renamed);
  await unchangedLegacy();
  assert.deepEqual(errors, []);
  console.log('PASS switching during link repair keeps A usable and leaves B’s repair retryable in B');

  const occupied = 'occupied.md', otherTitle = 'Different existing note';
  async function verifyOriginalStar() {
    await star(titleB, renamed, {expectedStarred: true});
    await star(otherTitle, occupied, {expectedStarred: false});
    await favorites([[renamed, titleB]]);
  }
  await writeFile(join(b.root, occupied), '# ' + otherTitle);
  await library(titleB);
  await page.getByRole('heading', {name: titleB, exact: true}).click();
  await moveNote(page, occupied);
  await page.locator('#note-task-status[data-state="failed"]').waitFor();
  assert.equal(await readFile(join(b.root, occupied), 'utf8'), '# ' + otherTitle);
  await context.close();
  await start();
  await verifyOriginalStar();
  await page.getByRole('heading', {name: titleB, exact: true}).click();
  interruptedMove = replyGate();
  await moveNote(page, occupied);
  await interruptedMove.untilStarted();
  await context.close();
  interruptedMove.release();
  interruptedMove = null;
  await start();
  await verifyOriginalStar();
  await page.getByRole('heading', {name: titleB, exact: true}).click();
  const deliberate = 'deliberate.md';
  await moveNote(page, deliberate);
  await page.waitForFunction(path => document.querySelector('#file-path').textContent === path, deliberate);
  await page.locator('#note-task-drawer').waitFor({state: 'hidden'});
  await page.locator('#back').click();
  await favorites([[deliberate, titleB]]);
  console.log('PASS a conflict and interruption leave the destination unstarred; a later acknowledged rename transfers the original star');

  await library(otherTitle);
  await page.getByRole('heading', {name: otherTitle, exact: true}).click();
  await limitStorage();
  await moveNote(page, longer);
  await page.waitForFunction(path => document.querySelector('#file-path').textContent === path, longer);
  await context.close();
  await start();
  await star(otherTitle, longer, {expectedStarred: false});
  await favorites([[deliberate, titleB]]);
  await unchangedLegacy();
  assert.deepEqual(errors, []);
  console.log('PASS an unstarred note can move to a longer path at quota and reopens unstarred');
} finally {
  pickerGate?.release();
  moveGate?.release();
  interruptedMove?.release();
  repairGate?.release();
  await context?.close();
  await Promise.all([a.close(), b.close(), rm(profile, {recursive: true, force: true})]);
}
