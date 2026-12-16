import assert from 'node:assert/strict';
import {readFile, rename, unlink, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {chromium} from 'playwright';
import {CandidateRepository, batchesFor, validateResponse} from '../web/organization.js';
import {ActionRepository} from '../web/actions.js';
import {storageFixture} from './action-adapter.js';

const assets = process.env.LIBRARY_ASSETS_DIR || 'build/web';
const manifest = JSON.parse(await readFile(join(assets, 'asset-manifest.json'), 'utf8'));
const browser = await chromium.launch({executablePath: process.env.CHROME_PATH});
try {
  await recoveryJourney('manual');
  await recoveryJourney('automatic');
} finally { await browser.close(); }

async function recoveryJourney(mode) {
  const fixture = await storageFixture();
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  try {
    // Use stable Candidate IDs so A is the first record in the real Workspace index.
    const labels = mode === 'manual' ? ['A', 'B'] : ['A', 'B', 'C', 'D'];
    const ids = labels.flatMap((_, i) => ['00000000-0000-4000-8000-00000000000' + (i + 1), crypto.randomUUID()]);
    const candidates = new CandidateRepository(fixture.adapter, {newId: () => ids.shift()});
    await candidates.open();
    for (const label of labels) {
      const path = label + '.md', text = 'Original evidence for ' + label;
      await writeFile(join(fixture.root, path), text);
      const [batch] = batchesFor([{path, text}]);
      const [fields] = validateResponse(JSON.stringify({candidates: [{type: 'action', content: label,
        placement: 'Actions', reasoning: 'Explicit source', relevance: 'Under review',
        sources: [{fragmentId: batch.fragmentId, quote: text}]}]}), batch);
      await candidates.save({...fields, status: 'suggested'});
    }
    const reads = [];
    await page.exposeFunction('bridge', async request => {
      try {
        if (request.cmd === 'read') {
          reads.push(request.path);
          return {text: await readFile(join(fixture.root, request.path), 'utf8')};
        }
        if (request.cmd === 'aiSettings') return {address: '', model: '', configured: false};
        return await fixture.adapter(request.cmd, request);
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
    const organize = () => page.locator('[data-view=organize]').click();
    const card = label => page.getByRole('article', {name: '建议：' + label, exact: true});
    const recover = label => card(label).getByRole('button', {name: /^恢复已确认的决定/}).click();
    const receipt = (label, state) => card(label).getByText('处理决定：确认，' + state, {exact: true}).waitFor();
    await page.goto('https://notes.test/');
    await organize();
    for (const label of labels.filter(label => label !== 'D')) {
      fixture.fail((cmd, args) => cmd === 'actionWrite' && args.path.startsWith('revisions/') && JSON.parse(args.text).entityType === 'action');
      await card(label).getByRole('button', {name: /^确认此建议/}).click();
      await receipt(label, '待恢复');
    }
    const [a, b, c, d] = (await candidates.query()).actions;
    assert.deepEqual([a.description, b.description], ['A', 'B']);
    await writeFile(join(fixture.root, 'A.md'), 'Changed after confirmation');
    reads.length = 0;
    const actions = new ActionRepository(fixture.adapter);
    await actions.open();
    if (mode === 'manual') {
      // Interrupt B after its target commits so a second click must replay the receipt.
      fixture.fail((cmd, args) => cmd === 'actionWrite' && args.path.startsWith('revisions/') && JSON.parse(args.text).review?.state === 'done');
      await recover('B');
      await page.waitForFunction(() => !document.querySelector('[aria-label="恢复已确认的决定：B"]').disabled);
      console.log('First B retry', {reads, actions: (await actions.query()).actions.map(r => r.description)});
      assert.deepEqual(reads, ['B.md']);
      assert.deepEqual(await actions.history(a.review.target.entityId), []);
      assert.deepEqual(await actions.history(b.review.target.entityId), [b.review.target]);
      await recover('B');
    } else {
      // A sibling revision at C's target must survive recovery, including receipt replay.
      const target = c.review.target;
      for (const branch of [target, {...target, revision: crypto.randomUUID(), description: 'Peer decision'}]) {
        await fixture.adapter('actionWrite', {workspaceId: target.workspaceId,
          path: `revisions/${target.entityId}/${branch.revision}.json`, text: JSON.stringify(branch)});
      }
      // D has a saved suggestion and a missing current file. Repair must never confirm it.
      const currentD = `candidates/${d.entityId}.json`;
      await unlink(join(fixture.root, 'LocalNotesData', currentD));
      fixture.fail((cmd, args) => cmd === 'actionWrite' && args.path === currentD, 100);
      await page.reload();
      await organize();
      await receipt('A', '待恢复');
      console.log('Automatic scan', {reads, receipts: (await candidates.query()).actions.map(r => [r.description, r.review?.state])});
      await card('A').locator('.candidate-error').filter({hasText: 'A.md'}).waitFor();
      await card('C').locator('.candidate-error').filter({hasText: '同步冲突'}).waitFor();
      await card('D').getByText('等待你确认', {exact: true}).waitFor();
      await card('D').locator('.candidate-error').filter({hasText: '本地记录暂未恢复完整'}).waitFor();
    }
    await receipt('B', '已保存');
    await recover('A');
    await card('A').locator('.candidate-error').filter({hasText: 'A.md'}).waitFor();
    const diagnostic = card('A').locator('.candidate-error details');
    await diagnostic.getByText('查看技术详情').click();
    assert.match(await diagnostic.locator('pre').innerText(), /Source changed/);
    assert.equal(await page.locator('#ai-review-feedback').textContent(), '');
    await page.reload();
    await organize();
    await receipt('B', '已保存');
    await receipt('A', '待恢复');
    assert.deepEqual((await actions.query()).actions.filter(r => !r.syncState), [b.review.target]);
    assert.deepEqual(await actions.history(b.review.target.entityId), [b.review.target]);
    assert.deepEqual(await actions.history(a.review.target.entityId), []);
    const stored = (await candidates.query()).actions;
    assert.deepEqual(stored.map(r => r.review?.state), c ? ['pending', 'done', 'pending', undefined] : ['pending', 'done']);
    assert.equal(await readFile(join(fixture.root, 'A.md'), 'utf8'), 'Changed after confirmation');
    if (c) {
      await card('C').locator('.candidate-error').filter({hasText: '同步冲突'}).waitFor();
      assert.deepEqual((await actions.history(c.review.target.entityId)).map(r => r.description).sort(), ['C', 'Peer decision']);
      if (process.env.RECOVERY_SCREENSHOT) {
        await card('A').locator('.candidate-error').scrollIntoViewIfNeeded();
        await page.screenshot({path: process.env.RECOVERY_SCREENSHOT});
      }
      await page.locator('[data-view=notes]').click();
      const offlineRoot = fixture.root + '-unavailable';
      await rename(fixture.root, offlineRoot);
      await organize();
      await page.locator('#ai-review-feedback').filter({hasText: '重新打开整理'}).waitFor();
      await page.locator('#ai-review-feedback summary').click();
      assert.match(await page.locator('#ai-review-feedback pre').innerText(), /Workspace directory unavailable/);
      assert.equal(await page.locator('[data-candidate]').count(), 0);
      await rename(offlineRoot, fixture.root);
      await page.reload();
      await organize();
      await receipt('B', '已保存');
    }
    console.log(mode, 'A pending, zero A revisions. B done, one exact Action revision after retry and reload.');
  } finally { await page.close(); await fixture.close(); }
}
