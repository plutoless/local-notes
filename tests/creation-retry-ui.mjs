import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {chromium} from 'playwright';
import {ActionRepository} from '../web/actions.js';
import {InitiativeRepository} from '../web/initiatives.js';
import {storageFixture} from './action-adapter.js';

const assets = process.env.LIBRARY_ASSETS_DIR || 'build/web';
const manifest = JSON.parse(await readFile(join(assets, 'asset-manifest.json'), 'utf8'));
const fixture = await storageFixture();
const otherWorkspace = await storageFixture();
let workspace = fixture;
const browser = await chromium.launch({executablePath: process.env.CHROME_PATH});
try {
  const page = await browser.newPage();
  let failure, submitted, historyUnavailable = false;
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.exposeFunction('bridge', async request => {
    try {
      if (request.cmd === 'actionFiles' && historyUnavailable) throw Error('History unavailable');
      const revision = request.cmd === 'actionWrite' && request.path.startsWith('revisions/');
      if (revision && failure) submitted = JSON.parse(request.text);
      if (revision && failure === 'before') {
        failure = null;
        throw Error('Write unavailable');
      }
      const result = await workspace.adapter(request.cmd, request);
      if (revision && (failure === 'after' || failure === 'uncertain')) {
        historyUnavailable = failure === 'uncertain';
        failure = null;
        throw Error('Lost acknowledgement');
      }
      return result;
    } catch (error) { return {error: error.message}; }
  });
  await page.addInitScript(() => {
    window.NotesNative = {request: async message => {
      const request = JSON.parse(message);
      window.nativeReply(request.id, await window.bridge(request));
    }};
  });
  await page.route('https://notes.test/**', async route => {
    const path = new URL(route.request().url()).pathname.slice(1) || 'index.html';
    if (!Object.hasOwn(manifest, path)) return route.abort();
    await route.fulfill({body: await readFile(join(assets, path)), contentType: manifest[path]});
  });
  await page.goto('https://notes.test/');
  for (const [kind, field, id, Repository] of [
    ['action', 'description', 'data-entity-id', ActionRepository],
    ['initiative', 'title', 'data-initiative-id', InitiativeRepository]
  ]) {
    async function openList() {
      await page.reload();
      await page.locator('.home-tools').waitFor();
      await page.locator('[data-view=' + kind + 's]').click();
    }
    const control = name => page.locator('#' + kind + '-' + name);
    async function save() {
      await control('save').click();
      if (kind === 'action') await page.locator('#action-save-state[data-state=saved]').waitFor();
      else await control('drawer').waitFor({state: 'hidden'});
    }
    const input = control(field);
    async function records(label) {
      const repository = new Repository(workspace.adapter);
      await repository.open();
      return (await repository.query({search: label})).actions;
    }
    async function verify(label, count, expectedId) {
      const saved = await records(label);
      assert.deepEqual(saved.map(record => record[field]), Array(count).fill(label));
      const ids = saved.map(record => record.entityId).sort();
      assert.equal(new Set(ids).size, count);
      if (expectedId) assert.deepEqual(ids, [expectedId]);
      await openList();
      const rows = page.locator('#items [' + id + ']').filter({hasText: label});
      await rows.first().waitFor();
      assert.deepEqual((await rows.evaluateAll((nodes, id) => nodes.map(node => node.getAttribute(id)), id)).sort(), ids);
      console.log('PASS', label, ids);
      return saved;
    }
    async function failSave(stage) {
      failure = stage;
      await control('save').click();
      await page.locator('#' + kind + '-save-state[data-state=failed]').waitFor();
      assert.equal(failure, null);
      return submitted;
    }
    for (const scenario of ['immediate retry', 'reopened draft', 'pre-write failure', 'edited retry', 'unavailable history']) {
      const label = kind + ' ' + scenario;
      await openList();
      await control('new').click();
      await input.fill(label);
      const failureStage = {'pre-write failure': 'before', 'unavailable history': 'uncertain'};
      const attempted = await failSave(failureStage[scenario] || 'after');
      assert.equal(await input.inputValue(), label);
      if (scenario === 'pre-write failure') assert.deepEqual(await records(label), []);
      if (scenario === 'reopened draft') {
        // Restart against an independent Workspace before returning to the originating draft.
        workspace = otherWorkspace;
        await openList();
        await control('new').click();
        assert.equal(await input.inputValue(), '');
        await input.fill(label);
        await save();
        const [independent] = await verify(label, 1);
        assert.notEqual(independent.entityId, attempted.entityId);
        workspace = fixture;
        await openList();
        await control('recover').click();
        assert.equal(await input.inputValue(), label);
      }
      if (historyUnavailable) {
        await control('save').click();
        await control('save-state').getByText('History unavailable', {exact: false}).waitFor({state: 'attached'});
        await control(kind === 'action' ? 'back' : 'discard').click();
        await page.getByRole('button', {name: '放弃更改并离开'}).click();
        await control('drawer').waitFor({state: 'hidden'});
        historyUnavailable = false;
        await control('recover').click();
        await input.waitFor();
        assert.equal(await input.inputValue(), label);
      }
      const finalLabel = scenario === 'edited retry' ? label + ' revised' : label;
      if (scenario === 'edited retry') await input.fill(finalLabel);
      await save();
      const [record] = await verify(finalLabel, 1, attempted.entityId);
      if (scenario === 'edited retry') assert.deepEqual(record.parents, [attempted.revision]);
      else assert.equal(record.revision, attempted.revision);
    }
    const label = kind + ' matching content';
    for (let draft = 0; draft < 2; draft++) {
      await control('new').click();
      await input.fill(label);
      await save();
      await openList();
    }
    await verify(label, 2);
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await fixture.close();
  await otherWorkspace.close();
}
