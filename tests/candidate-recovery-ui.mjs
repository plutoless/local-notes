import {openFullWorkspace} from './packaged-page.js';
import assert from 'node:assert/strict';
import {readFile, rename, unlink, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {chromium} from 'playwright';
import {CandidateRepository, batchesFor, validateResponse} from '../web/organization.js';
import {interruptTopicDecision} from './topic-fixture.js';
import {Library} from '../web/library.js';
import {fingerprint} from '../web/initiatives.js';
import {ActionRepository} from '../web/actions.js';
import {moveNote, showReaderDetails, closeNoteInfo} from './form-journeys.js';
import {storageFixture} from './action-adapter.js';

const assets = process.env.LIBRARY_ASSETS_DIR || 'build/web';
const manifest = JSON.parse(await readFile(join(assets, 'asset-manifest.json'), 'utf8'));
const browser = await chromium.launch({executablePath: process.env.CHROME_PATH});
try {
  await recoveryJourney('move-manual', ['A']);
  await recoveryJourney('move-automatic', ['A']);
  await recoveryJourney('move-editor', ['A']);
  await recoveryJourney('move-partial', ['A']);
  await recoveryJourney('move-unrelated', ['A']);
  await recoveryJourney('unavailable-store', ['A']);
  for (const quota of ['none', 'local', 'both']) await recoveryJourney('move-no-capture', ['A'], quota);
  for (const quota of ['local', 'both']) await recoveryJourney('move-legacy', ['A', 'B'], quota);
  await recoveryJourney('topics', ['Atlas', 'Harbor', 'Summit', 'Delta']);
  await recoveryJourney('manual', ['A', 'B']);
  await recoveryJourney('automatic', ['A', 'B', 'C', 'D']);
} finally { await browser.close(); }

async function recoveryJourney(mode, labels, quota = 'none') {
  const fixture = await storageFixture();
  const page = await browser.newPage(mode === 'topics' ? {deviceScaleFactor: 2} : {});
  page.setDefaultTimeout(8000);
  try {
    // Stable Candidate IDs keep the supplied order in the real Workspace index.
    const type = mode === 'topics' ? 'topic' : 'action';
    const ids = labels.flatMap((_, i) => ['00000000-0000-4000-8000-00000000000' + (i + 1), crypto.randomUUID()]);
    const candidates = new CandidateRepository(fixture.adapter, {newId: () => ids.shift()});
    await candidates.open();
    for (const label of labels) {
      const note = mode === 'move-legacy' ? 'A' : label;
      const path = note + '.md', text = 'Original evidence for ' + note;
      await writeFile(join(fixture.root, path), text);
      const [batch] = batchesFor([{path, text}]);
      const [fields] = validateResponse(JSON.stringify({candidates: [{type, content: label,
        placement: type === 'topic' ? 'Topics' : 'Actions', reasoning: 'Explicit source', relevance: 'Under review',
        sources: [{fragmentId: batch.fragmentId, quote: text}]}]}), batch);
      if (mode === 'move-editor') fields.sources.push({...fields.sources[0], quote: 'evidence for A'});
      await candidates.save({...fields, status: 'suggested'});
    }
    const reads = [];
    let warningPath;
    await page.exposeFunction('bridge', async request => {
      try {
        if (request.cmd === 'move') {
          assert.equal(request.workspaceId, candidates.workspaceId);
          const source = join(fixture.root, request.path);
          assert.equal(await readFile(source, 'utf8'), request.expected);
          await rename(source, join(fixture.root, request.target));
          return {};
        }
        if (request.cmd === 'read') {
          reads.push(request.path);
          return {text: await readFile(join(fixture.root, request.path), 'utf8')};
        }
        if (request.cmd === 'aiSettings') return {address: '', model: '', configured: false};
        const result = await fixture.adapter(request.cmd, request);
        if (warningPath && request.cmd === 'actionFiles' && request.entityType === 'candidate') {
          delete result.files[warningPath];
          delete result.stamps[warningPath];
          result.warnings.push({path: warningPath, message: 'Temporary read failure'});
          warningPath = null;
        }
        return result;
      } catch (error) { return {error: error.message}; }
    });
    await page.addInitScript(({quota, legacy}) => {
      const exhaustStorage = () => {
        const write = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (quota === 'both' || this === localStorage) throw new DOMException('Full', 'QuotaExceededError');
          return write.call(this, key, value);
        };
        window.restoreStorage = () => { Storage.prototype.setItem = write; };
      };
      if (window.name === 'upgrade-at-quota') exhaustStorage();
      window.NotesNative = {request: async message => {
        const request = JSON.parse(message);
        const reply = await window.bridge(request);
        if (!legacy && request.cmd === 'move' && quota !== 'none') exhaustStorage();
        window.nativeReply(request.id, reply);
      }};
    }, {quota, legacy: mode === 'move-legacy'});
    await page.route('https://notes.test/**', async route => {
      const path = new URL(route.request().url()).pathname.slice(1) || 'index.html';
      if (!Object.hasOwn(manifest, path)) return route.abort();
      await route.fulfill({body: await readFile(join(assets, path)), contentType: manifest[path]});
    });
    const organize = () => page.locator('[data-view=organize]').click();
    const card = label => page.getByRole('article', {name: '建议：' + label, exact: true});
    const recover = label => card(label).getByRole('button', {name: /^恢复已确认的决定/}).click();
    const receipt = (label, state) => card(label).getByText('处理决定：确认，' + state, {exact: true}).waitFor();
    await openFullWorkspace(page);
    if (mode === 'unavailable-store') {
      await page.locator('[data-view=notes]').click();
      await page.locator('#items [data-path="A.md"]').click();
      await page.locator('#reading').waitFor();
      fixture.fail((cmd, args) => args.entityType === 'candidate' && ['actionFiles', 'actionQuery'].includes(cmd), 10);
      await moveNote(page, 'ordinary.md');
      await page.waitForFunction(() => document.querySelector('#file-path').textContent === 'ordinary.md');
      await page.locator('#notice').filter({hasText: '来源无法核验'}).waitFor();
      assert.equal(await readFile(join(fixture.root, 'ordinary.md'), 'utf8'), 'Original evidence for A');
      await assert.rejects(readFile(join(fixture.root, 'A.md')), {code: 'ENOENT'});
      console.log('Unavailable Candidate store allowed the ordinary Note move and reported unverified links');
      return;
    }
    if (type === 'topic') return await topicJourney({fixture, page, candidates, organize, card, recover, receipt});
    await organize();
    for (const label of labels.filter(label => label !== 'D' && (mode !== 'move-legacy' || label === 'A'))) {
      fixture.fail((cmd, args) => cmd === 'actionWrite' && args.path.startsWith('revisions/') && JSON.parse(args.text).entityType === 'action');
      await card(label).getByRole('button', {name: /^确认此建议/}).click();
      await receipt(label, '待恢复');
    }
    const [a, b, c, d] = (await candidates.query()).actions;
    if (mode.startsWith('move-')) {
      const actions = new ActionRepository(fixture.adapter);
      await actions.open();
      const target = a.review.target;
      assert.deepEqual(await actions.history(target.entityId), []);
      const openAction = async () => {
        await page.locator('[data-view=focus]').click();
        await page.getByRole('button', {name: '全部行动', exact: true}).click();
        await page.locator(`#items [data-entity-id="${target.entityId}"]`).click();
      };
      const retryRepair = async () => {
        await page.locator('[data-view=notes]').click();
        await page.locator('#items [data-path="moved.md"]').click();
        await showReaderDetails(page);
        await page.locator('#note-info-open').click();
        await page.locator('#repair-links').click();
        await page.waitForFunction(() => document.querySelector('#repair-links').hidden);
        await closeNoteInfo(page);
      };
      if (mode === 'move-editor') {
        fixture.fail((cmd, args) => cmd === 'actionWrite' && args.path.startsWith('revisions/') && JSON.parse(args.text).review?.state === 'done');
        await recover('A');
        await page.waitForFunction(() => document.querySelector('[aria-label="恢复已确认的决定：A"]')?.disabled === false);
        assert.deepEqual(await actions.history(target.entityId), [target]);
        fixture.fail((cmd, args) => cmd === 'actionWrite' && args.path.startsWith('revisions/') && JSON.parse(args.text).entityType === 'action');
      }
      await card('A').getByRole('button', {name: /^打开来源：A.md/}).first().click();
      await page.locator('#reading').waitFor();
      if (mode === 'move-manual' || mode === 'move-legacy') {
        // Interrupt the first Candidate repair regardless of the repository's file enumeration order.
        fixture.fail((cmd, args) => cmd === 'actionWrite' && args.path.startsWith('revisions/') && JSON.parse(args.text).entityType === 'candidate');
      }
      if (mode === 'move-no-capture') fixture.fail((cmd, args) => args.entityType === 'candidate' && cmd === 'actionFiles');
      if (mode === 'move-partial') warningPath = `revisions/${a.entityId}/${a.revision}.json`;
      if (mode === 'move-unrelated') warningPath = `revisions/${crypto.randomUUID()}/${crypto.randomUUID()}.json`;
      await moveNote(page, 'moved.md');
      await page.waitForFunction(() => document.querySelector('#file-path').textContent === 'moved.md');
      const moved = join(fixture.root, 'moved.md'), original = 'Original evidence for A';
      assert.equal(await readFile(moved, 'utf8'), original);
      if (mode === 'move-partial' || mode === 'move-unrelated') {
        await page.locator('#note-task-drawer').waitFor({state: 'hidden'});
        const affected = mode === 'move-partial';
        assert.equal(await page.locator('#notice').filter({hasText: '来源无法核验'}).isVisible(), affected);
        assert.equal((await candidates.query()).actions[0].sources[0].path, affected ? 'A.md' : 'moved.md');
        await writeFile(join(fixture.root, 'A.md'), original);
        await page.reload();
        await organize();
        await receipt('A', affected ? '待恢复' : '已保存');
        assert.equal((await actions.history(target.entityId)).length, affected ? 0 : 1);
        console.log(mode, 'scoped immediate review guidance and replay after reload');
        return;
      }
      if (mode === 'move-editor') {
        await writeFile(join(fixture.root, 'A.md'), original);
        await openAction();
        await page.locator('#action-back').click();
        await page.locator('#action-drawer').waitFor({state: 'hidden'});
        assert.deepEqual(await actions.history(target.entityId), [target]);
        await page.locator(`#items [data-entity-id="${target.entityId}"]`).click();
        const save = async () => {
          await page.locator('#action-save').click();
          await page.locator('#action-save-state[data-state=saved]').waitFor();
        };
        await page.locator('#action-description').fill('Later edit');
        await save();
        await page.reload();
        await actions.open();
        assert.deepEqual((await actions.query()).actions[0].sources, target.sources);
        await retryRepair();
        await page.reload();
        await organize();
        await receipt('A', '已保存');
        await actions.open();
        const [saved] = (await actions.query()).actions;
        assert.equal(saved.description, 'Later edit');
        const movedSources = target.sources.map(source => ({...source, path: 'moved.md'}));
        assert.deepEqual(saved.sources, movedSources);
        assert.equal((await actions.history(target.entityId)).length, 3);
        await openAction();
        await page.locator('.action-source summary').first().click();
        await page.locator('.source-quote').first().fill('Original evidence');
        await save();
        await page.reload();
        await actions.open();
        const edited = {path: 'moved.md', quote: 'Original evidence', fingerprint: fingerprint(original)};
        assert.deepEqual((await actions.query()).actions[0].sources, [edited, movedSources[1]]);
        await openAction();
        await page.locator('.action-source summary').last().click();
        await page.locator('.source-path').last().fill('A.md');
        await save();
        await page.reload();
        await actions.open();
        assert.deepEqual((await actions.query()).actions[0].sources,
          [edited, {path: 'A.md', quote: 'evidence for A', fingerprint: fingerprint(original)}]);
        console.log('Editor kept untouched evidence through repair and reload, then discarded it only for edited rows');
        return;
      }
      let laterAction;
      if (mode === 'move-legacy') {
        assert.deepEqual((await candidates.query()).actions.map(card => card.sources[0].path), ['A.md', 'A.md']);
        await page.evaluate(id => {
          localStorage.setItem('pending-note-move:' + id, JSON.stringify({from: 'A.md', to: 'moved.md'}));
          window.name = 'upgrade-at-quota';
        }, candidates.workspaceId);
        laterAction = (await actions.save({description: 'Later Action', sources: target.sources})).record;
      }
      if (mode !== 'move-automatic') {
        await writeFile(join(fixture.root, 'A.md'), original);
        assert.equal((await candidates.query()).actions[0].sources[0].path, 'A.md');
        if (mode === 'move-no-capture' && quota === 'both') {
          await page.locator('#notice').filter({hasText: '重新加载'}).waitFor();
          await page.evaluate(() => window.restoreStorage());
        } else await page.reload();
        await organize();
        await card('A').getByText(/处理决定：确认/).waitFor();
        assert.deepEqual(await actions.history(target.entityId), []);
        await receipt('A', '待恢复');
        await card('A').locator('.candidate-error').filter({hasText: '重新分析'}).waitFor();
        if (mode === 'move-legacy' && quota === 'both') {
          await page.locator('#notice').filter({hasText: '重新加载'}).getByRole('button', {name: '关闭提示'}).click();
        }
        await recover('A');
        await page.waitForFunction(() => document.querySelector('[aria-label="恢复已确认的决定：A"]')?.disabled === false);
        await receipt('A', '待恢复');
        await card('A').locator('.candidate-error').filter({hasText: '重新分析'}).waitFor();
        assert.equal((await candidates.query({entityId: a.entityId})).actions[0].review.state, 'pending');
        await actions.open();
        assert.deepEqual(await actions.history(target.entityId), []);
        if (mode === 'move-legacy') {
          fixture.fail((cmd, args) => cmd === 'actionWrite' && JSON.parse(args.text).entityType === 'action');
          await card('B').getByRole('button', {name: /^确认此建议/}).click();
          await receipt('B', '待恢复');
          await page.evaluate(() => { window.name = ''; });
          if (quota === 'both') {
            assert.equal(await page.locator('#notice').filter({hasText: '重新加载'}).isVisible(), false);
            await page.evaluate(() => window.restoreStorage());
          } else await page.reload();
        }
        if (mode === 'move-no-capture') {
          if (quota !== 'none') {
            // After the first healthy replay the in-memory retry must survive another reload.
            if (quota === 'both') await page.reload();
            await retryRepair();
            await page.reload();
            await organize();
            await card('A').locator('.candidate-error').filter({hasText: '重新分析'}).waitFor();
            assert.deepEqual(await actions.history(target.entityId), []);
            await page.locator('[data-view=notes]').click();
            await page.locator('#items [data-path="moved.md"]').click();
            await showReaderDetails(page);
            await page.locator('#note-info-open').click();
            assert.equal(await page.locator('#repair-links').isVisible(), false);
          }
          console.log('Missing Candidate capture blocked identical replacement after retry, quota', quota);
          return;
        }
        await retryRepair();
        if (mode === 'move-legacy') {
          await page.locator('#notice').filter({hasText: '重新分析'}).waitFor();
          await page.reload();
          await organize();
          await card('A').locator('.candidate-error').filter({hasText: '重新分析'}).waitFor();
          await actions.open();
          await receipt('B', '已保存');
          assert.deepEqual(await actions.history(laterAction.entityId), [laterAction]);
          const fresh = (await actions.query()).actions.filter(row => row.entityId !== laterAction.entityId);
          assert.equal(fresh.length, 1);
          assert.equal(fresh[0].sources[0].path, 'A.md');
          assert.deepEqual(await actions.history(target.entityId), []);
          assert.equal((await candidates.query()).actions[0].sources[0].path, 'A.md');
          console.log('Legacy path-only repair retained the replacement Action and kept the older card pending after reload');
          return;
        }
        assert.equal((await candidates.query()).actions[0].sources[0].path, 'moved.md');
      }
      await writeFile(join(fixture.root, 'A.md'), 'Unrelated replacement');
      // Keep automatic recovery pending so the manual journey must use the retry control.
      if (mode === 'move-manual') await writeFile(moved, original + ' changed');
      await page.reload();
      await organize();
      if (mode === 'move-manual') {
        await receipt('A', '待恢复');
        await card('A').locator('.candidate-error').filter({hasText: 'moved.md'}).waitFor();
        assert.deepEqual(await actions.history(target.entityId), []);
        await writeFile(moved, original);
        await recover('A');
      }
      await receipt('A', '已保存');
      await page.reload();
      await organize();
      await receipt('A', '已保存');
      await actions.open();
      const expected = {...target, sources: [{...target.sources[0], path: 'moved.md'}]};
      assert.deepEqual((await actions.query()).actions, [expected]);
      assert.deepEqual(await actions.history(target.entityId), [expected]);
      await openAction();
      await page.getByRole('button', {name: '打开来源：moved.md', exact: true}).click();
      await page.locator('#reading').filter({hasText: original}).waitFor();
      assert.equal(await page.locator('#file-path').textContent(), 'moved.md');
      await showReaderDetails(page);
      await page.locator('#note-info-open').click();
      assert.equal(await page.locator('#repair-links').isVisible(), false);
      await closeNoteInfo(page);
      assert.equal(await readFile(join(fixture.root, 'A.md'), 'utf8'), 'Unrelated replacement');
      console.log(mode, 'opened moved.md with approved evidence from the single saved Action after reload', target.entityId);
      return;
    }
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
      assert.deepEqual([...new Set(reads)], ['B.md']);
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

async function topicJourney({fixture, page, candidates, organize, card, recover, receipt}) {
  const library = new Library(fixture.adapter);
  await library.open();
  const original = await readFile(join(fixture.root, 'reference.md'), 'utf8');
  const atlas = await library.saveTopic('Atlas', null, null, {path: 'reference.md', fingerprint: fingerprint(original)});
  const confirm = label => card(label).getByRole('button', {name: /^确认此建议/}).click();
  const filter = async (topic, path) => {
    const select = page.locator('#library-topic');
    await select.selectOption({label: topic.description});
    await page.waitForFunction(id => document.querySelector('#library-topic').value === id, topic.entityId);
    const labels = await select.locator('option').allTextContents();
    assert.equal(labels.filter(label => label === topic.description).length, 1);
    await page.locator('#library-page').filter({hasText: '已索引：1；'}).waitFor();
    await page.locator(`#items [data-path="${path}"]`).waitFor();
    assert.equal(await page.locator('#items [data-path]').count(), 1);
  };
  await organize();
  const checkCollision = async (topic, message) => {
    const error = card(topic.description).locator('.candidate-error').filter({hasText: message});
    await error.getByText('查看技术详情').click();
    assert.ok((await error.locator('pre').innerText()).includes(topic.entityId));
    return error;
  };
  await confirm('Atlas');
  const collision = await checkCollision(atlas, '请修改名称后再确认');
  const edit = card('Atlas').getByLabel('编辑建议', {exact: true});
  await card('Atlas').getByText('确认前编辑建议', {exact: true}).click();
  await edit.fill(' Atlas ');
  await collision.waitFor({state: 'hidden'});
  await confirm('Atlas');
  await collision.waitFor();
  assert.equal(await edit.inputValue(), ' Atlas ');
  assert.equal((await candidates.query()).actions[0].review, undefined);
  if (process.env.TOPIC_SCREENSHOT) {
    await card('Atlas').locator('.candidate-error').scrollIntoViewIfNeeded();
    await page.screenshot({path: process.env.TOPIC_SCREENSHOT});
  }
  await page.reload();
  await page.locator('[data-view=notes]').click();
  await filter(atlas, 'reference.md');
  await organize();
  await edit.waitFor();
  assert.equal(await edit.inputValue(), ' Atlas ');
  await edit.fill('Orion');
  await confirm('Atlas');
  await receipt('Atlas', '已保存');
  for (const [label, stage] of [['Harbor', 'target'], ['Summit', 'target'], ['Delta', 'receipt']]) {
    interruptTopicDecision(fixture, stage);
    await confirm(label);
    await receipt(label, '待恢复');
  }
  const [edited, blocked, healthy, written] = (await candidates.query()).actions;
  const harbor = await library.saveTopic('Harbor');
  await page.reload();
  await organize();
  await receipt('Harbor', '待恢复');
  await receipt('Summit', '已保存');
  await receipt('Delta', '已保存');
  await checkCollision(harbor, '名称可用后可重试');
  assert.deepEqual((await candidates.query({entityId: blocked.entityId})).actions, [blocked]);
  assert.deepEqual(await library.topics.history(blocked.review.target.entityId), []);
  for (const topic of [atlas, harbor, edited.review.target, healthy.review.target, written.review.target]) {
    assert.deepEqual(await library.topics.history(topic.entityId), [topic]);
  }
  await library.saveTopic('Dock', harbor);
  await recover('Harbor');
  await receipt('Harbor', '已保存');
  assert.deepEqual(await library.topics.history(blocked.review.target.entityId), [blocked.review.target]);
  await page.reload();
  await page.locator('[data-view=notes]').click();
  await filter(atlas, 'reference.md');
  await filter(edited.review.target, 'Atlas.md');
  await filter(blocked.review.target, 'Harbor.md');
  assert.equal(await readFile(join(fixture.root, 'reference.md'), 'utf8'), original);
  assert.equal(await readFile(join(fixture.root, 'Atlas.md'), 'utf8'), 'Original evidence for Atlas');
  console.log('Topics after reload', {atlas: atlas.entityId, orion: edited.review.target.entityId,
    recovered: blocked.review.target.entityId, healthy: healthy.review.target.entityId, receipt: written.review.target.revision});
}
