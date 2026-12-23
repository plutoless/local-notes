import {openFullWorkspace} from './packaged-page.js';
import {openToday} from './note-preview.js';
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
  let denyVerification = true, withheldIndexRevision, failure, submitted, unavailableSource = false, historyUnavailable = false;
  let withholdCachedIndex = false;
  await page.clock.install();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.exposeFunction('bridge', async request => {
    try {
      if (request.cmd === 'choose') {
        workspace = workspace === fixture ? otherWorkspace : fixture;
        return {};
      }
      if (request.cmd === 'actionFiles' && historyUnavailable) throw Error('History unavailable');
      if (request.cmd === 'read' && request.path === 'reference.md') {
        if (unavailableSource) throw Error('Source unavailable');
        return {text: await readFile(join(workspace.root, request.path), 'utf8')};
      }
      const revision = request.cmd === 'actionWrite' && request.path.startsWith('revisions/');
      if (revision && failure) submitted = JSON.parse(request.text);
      if (revision && failure === 'before') {
        failure = null;
        throw Error('Write unavailable');
      }
      const result = await workspace.adapter(request.cmd, request);
      if (withholdCachedIndex && request.cmd === 'actionIndex' && request.entityType === 'action' && request.records) {
        withholdCachedIndex = false;
        return null; // Focus refreshed the durable index after reload, but its reply was lost.
      }
      if (request.cmd === 'actionIndex' && request.record &&
          (failure === 'index' || withheldIndexRevision === request.record.revision)) {
        submitted = request.record;
        const {actions} = await workspace.adapter('actionQuery', {
          workspaceId: submitted.workspaceId, entityType: submitted.entityType, entityId: submitted.entityId
        });
        assert.deepEqual(actions, [submitted]);
        console.log('Withholding committed index row', submitted.entityId, submitted.revision);
        if (failure === 'index') {
          historyUnavailable = denyVerification;
          withheldIndexRevision = submitted.revision;
          failure = null;
        }
        return null;
      }
      if (failure === 'current' && request.cmd === 'actionWrite' && request.path.startsWith('actions/')) {
        submitted = JSON.parse(request.text);
        assert.deepEqual(JSON.parse(await readFile(join(workspace.root, 'LocalNotesData', request.path), 'utf8')), submitted);
        console.log('Withholding committed current record', submitted.entityId, submitted.revision);
        historyUnavailable = denyVerification;
        failure = null;
        return null;
      }
      if (revision && (failure === 'after' || failure === 'uncertain')) {
        historyUnavailable = failure === 'uncertain';
        failure = null;
        return null; // The adapter committed. The bridge never calls nativeReply.
      }
      return result;
    } catch (error) { return {error: error.message}; }
  });
  await page.addInitScript(() => {
    window.withheldReplies = [];
    window.NotesNative = {request: async message => {
      const request = JSON.parse(message);
      if (request.cmd === 'actionFiles' && window.repliesFromPreviousDocument?.length) {
        for (const id of window.repliesFromPreviousDocument.splice(0)) window.nativeReply(id, {});
      }
      const result = await window.bridge(request);
      if (result === null) window.withheldReplies.push(request.id);
      else window.nativeReply(request.id, result);
    }};
  });
  await page.route('https://notes.test/**', async route => {
    const path = new URL(route.request().url()).pathname.slice(1) || 'index.html';
    if (!Object.hasOwn(manifest, path)) return route.abort();
    await route.fulfill({body: await readFile(join(assets, path)), contentType: manifest[path]});
  });
  await openFullWorkspace(page);
  for (const [kind, field, id, Repository] of [
    ['action', 'description', 'data-entity-id', ActionRepository],
    ['initiative', 'title', 'data-initiative-id', InitiativeRepository]
  ]) {
    async function openList({loseFocusRefresh = false} = {}) {
      // The desktop home starts the cached Action refresh as soon as it opens.
      withholdCachedIndex = loseFocusRefresh;
      await page.reload();
      if (loseFocusRefresh) {
        await page.waitForFunction(() => window.withheldReplies.length > 0);
        await page.clock.fastForward(16_000);
      }
      await openToday(page);
      await page.locator('[data-view=' + kind + 's]').click();
    }
    const control = name => page.locator('#' + kind + '-' + name);
    async function save() {
      await control('save').click();
      if (kind === 'action') {
        await page.locator('#action-save-state[data-state=saved]').waitFor();
        await page.locator('#action-form:not([inert])').waitFor();
      }
      else await control('drawer').waitFor({state: 'hidden'});
    }
    const input = control(field);
    async function records(label) {
      const {workspaceId} = await workspace.adapter('workspace');
      return (await workspace.adapter('actionQuery', {workspaceId, entityType: kind, search: label})).actions;
    }
    async function verify(label, count, expectedId) {
      // Inspect the live index and files before opening a repository, which can repair both.
      const saved = await records(label);
      for (const record of saved) {
        for (const path of [kind + 's/' + record.entityId, 'revisions/' + record.entityId + '/' + record.revision]) {
          const data = await readFile(join(workspace.root, 'LocalNotesData', path + '.json'), 'utf8');
          assert.deepEqual(JSON.parse(data), record);
        }
      }
      assert.deepEqual(saved.map(record => record[field]), Array(count).fill(label));
      const ids = saved.map(record => record.entityId).sort();
      assert.equal(new Set(ids).size, count);
      if (expectedId) assert.deepEqual(ids, [expectedId]);
      const reopened = new Repository(workspace.adapter);
      await reopened.open();
      assert.deepEqual((await reopened.query({search: label})).actions, saved);
      await openList();
      const rows = page.locator('#items [' + id + ']').filter({hasText: label});
      await rows.first().waitFor();
      assert.deepEqual((await rows.evaluateAll((nodes, id) => nodes.map(node => node.getAttribute(id)), id)).sort(), ids);
      console.log('PASS', label, ids);
      return saved;
    }
    async function submitWithFault(stage) {
      const priorReplies = await page.evaluate(() => window.withheldReplies.length);
      failure = stage;
      await control('save').click();
      if (stage !== 'before') {
        await page.waitForFunction(count => window.withheldReplies.length > count, priorReplies);
        await page.clock.fastForward(16_000);
        assert.equal(failure, null);
      }
    }
    async function failSave(stage) {
      await submitWithFault(stage);
      await page.locator('#' + kind + '-save-state[data-state=failed]').waitFor({timeout: 5000});
      assert.equal(await control('save').isEnabled(), true);
      assert.equal(failure, null);
      return submitted;
    }
    async function deliverLateReplies() {
      await page.evaluate(() => {
        for (const id of window.withheldReplies.splice(0)) window.nativeReply(id, {});
      });
    }

    if (kind === 'action') {
      for (const stage of ['current', 'index']) {
        // With readable storage, the missing callback alone needs no second Save.
        const automatic = 'action ' + stage + ' automatic';
        await openList();
        await control('new').click();
        await input.fill(automatic);
        denyVerification = false;
        await submitWithFault(stage);
        const automaticAttempt = submitted;
        await page.locator('#action-save-state[data-state=saved]').waitFor({timeout: 5000});
        await deliverLateReplies();
        assert.deepEqual(await verify(automatic, 1, automaticAttempt.entityId), [automaticAttempt]);
        withheldIndexRevision = null;
        denyVerification = true;

        for (const reopen of [false, true]) {
          const label = `action ${stage} ${reopen ? 'reopened' : 'immediate'}`;
          await openList();
          await control('new').click();
          await input.fill(label);
          const attempt = await failSave(stage);
          assert.deepEqual(await records(label), stage === 'index' ? [attempt] : []);
          const expected = reopen ? label + ' edited' : label;
          if (reopen) {
            await input.fill(expected);
            await control('save').click();
            await control('save-state').getByText(/History unavailable/).waitFor({state: 'attached'});
            const originalReplies = await page.evaluate(() => window.withheldReplies.slice());
            assert.ok(originalReplies.length);
            assert.equal(await input.inputValue(), expected);
            historyUnavailable = false;
            await openList({loseFocusRefresh: stage === 'index'});
            await control('recover').click();
            assert.equal(await input.inputValue(), expected);
            await page.evaluate(ids => { window.repliesFromPreviousDocument = ids; }, originalReplies);
          } else {
            historyUnavailable = false;
            if (stage === 'current') {
              // The index repair itself commits but its reply also never arrives.
              await failSave('index');
              historyUnavailable = false;
            }
          }
          await save();
          if (reopen) assert.deepEqual(await page.evaluate(() => window.repliesFromPreviousDocument), []);
          withheldIndexRevision = null;

          if (!reopen) {
            await control('back').click();
            await page.locator('.directory-details summary').click();
            await page.locator('#choose').click();
            await page.locator('[data-view=actions]').click();
            await control('new').click();
            const foreignDraft = 'Independent draft after ' + label;
            await input.fill(foreignDraft);
            await deliverLateReplies();
            assert.equal(workspace, otherWorkspace);
            assert.equal(await input.inputValue(), foreignDraft);
            assert.equal(await control('save').isEnabled(), true);
            assert.deepEqual(await records(label), []);
            await control('back').click();
            await page.getByRole('button', {name: '放弃更改并离开'}).click();
            workspace = fixture;
          }
          // Count the original and edited labels together before open() can repair the index.
          const indexed = await records(label);
          assert.deepEqual(indexed.map(record => record.entityId), [attempt.entityId]);
          const [record] = indexed;
          const {files} = await workspace.adapter('actionFiles', {workspaceId: attempt.workspaceId, entityType: kind});
          const matching = Object.entries(files).filter(([, text]) => JSON.parse(text).description?.startsWith(label));
          const revisions = matching.filter(([path]) => path.startsWith('revisions/')).map(([, text]) => JSON.parse(text));
          assert.deepEqual(matching.filter(([path]) => path.startsWith('actions/')).map(([path]) => path),
            [`actions/${attempt.entityId}.json`]);
          assert.deepEqual(revisions.find(row => row.revision === attempt.revision), attempt);
          assert.equal(revisions.length, reopen ? 2 : 1);
          if (reopen) assert.deepEqual(record.parents, [attempt.revision]);
          else assert.deepEqual(record, attempt);
          await verify(expected, 1, attempt.entityId);
          console.log('Verified revision history', record.entityId, revisions.map(row => row.revision));
        }
      }
    }
    const scenarios = ['immediate retry', 'reopened draft', 'pre-write failure'];
    if (kind === 'initiative') scenarios.push('end recovered initiative');
    for (const scenario of scenarios) {
      const label = kind + ' ' + scenario;
      await openList();
      await control('new').click();
      await input.fill(label);
      if (scenario === 'immediate retry') {
        const details = control(kind === 'action' ? 'source-options' : 'link-details');
        await details.locator('summary').first().click();
        await control(kind === 'action' ? 'add-source' : 'add-link').click();
        const row = page.locator(kind === 'action' ? '#action-sources' : '.initiative-source');
        await row.locator('input').fill('reference.md');
        await row.locator('textarea').fill('Run the sample command');
      }
      const stages = {'immediate retry': 'after', 'reopened draft': 'uncertain', 'pre-write failure': 'before', 'end recovered initiative': 'uncertain'};
      const attempted = await failSave(stages[scenario]);
      assert.equal(await input.inputValue(), label);
      if (scenario === 'pre-write failure') {
        assert.deepEqual(await records(label), []);
        const {files} = await workspace.adapter('actionFiles', {workspaceId: attempted.workspaceId, entityType: kind});
        assert.equal(Object.keys(files).some(path => path.includes(attempted.entityId)), false);
      }
      if (historyUnavailable) {
        await control('save').click();
        await control('save-state').getByText('History unavailable', {exact: false}).waitFor({state: 'attached'});
        await control(kind === 'action' ? 'back' : 'discard').click();
        await page.getByRole('button', {name: '放弃更改并离开'}).click();
        await control('drawer').waitFor({state: 'hidden'});
        historyUnavailable = false;
        // Restart against an independent Workspace before returning to the original draft.
        if (scenario === 'reopened draft') {
          workspace = otherWorkspace;
          await openList();
          await control('new').click();
          assert.equal(await input.inputValue(), '');
          await input.fill(label);
          await save();
          const [independent] = await verify(label, 1);
          assert.notEqual(independent.entityId, attempted.entityId);
          workspace = fixture;
        }
        await openList();
        await control('recover').click();
        await input.waitFor();
        assert.equal(await input.inputValue(), label);
      }

      const endRecovered = scenario === 'end recovered initiative';
      let linked;
      if (endRecovered) {
        const otherWriter = new InitiativeRepository(workspace.adapter);
        await otherWriter.open();
        const actions = new ActionRepository(workspace.adapter);
        await actions.open();
        linked = (await actions.save({description: 'Follow up', initiativeId: attempted.entityId})).record;
        await control('status').selectOption('ended');
        await control('save').click();
        await control('save-state').getByText(/请为每项未完成行动选择/).waitFor();
        assert.equal((await records(label))[0].status, 'active');
        await page.locator('#initiative-decisions select[data-action="' + linked.entityId + '"]').selectOption('completed');
      }
      unavailableSource = scenario === 'immediate retry';
      await save();
      if (unavailableSource) await deliverLateReplies();
      unavailableSource = false;
      if (kind === 'action' && scenario === 'reopened draft') {
        await input.fill('Discard this later edit');
        await control('back').click();
        await page.getByRole('button', {name: '放弃更改并离开'}).click();
        await openList();
        await page.locator('#items [data-entity-id="' + attempted.entityId + '"]').click();
        await input.waitFor();
        assert.equal(await input.inputValue(), label);
        await control('back').click();
      }
      const [record] = await verify(label, 1, attempted.entityId);
      if (endRecovered) {
        assert.deepEqual(record.parents, [attempted.revision]);
        assert.equal(record.status, 'ended');
        const {actions} = await workspace.adapter('actionQuery', {workspaceId: record.workspaceId, entityType: 'action', entityId: linked.entityId});
        assert.equal(actions[0].status, 'completed');
      } else assert.equal(record.revision, attempted.revision);
      assert.deepEqual(record.sources, attempted.sources);

      if (scenario === 'pre-write failure') {
        await control('new').click();
        await input.fill(label);
        await save();
        await verify(label, 2);
      }
    }
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await fixture.close();
  await otherWorkspace.close();
}
