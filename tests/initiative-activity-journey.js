import assert from 'node:assert/strict';
import {readFile, writeFile, utimes} from 'node:fs/promises';
import {join} from 'node:path';
import {ActionRepository} from '../web/actions.js';
import {InitiativeRepository, fingerprint} from '../web/initiatives.js';
import {closeSavedAction, enterNoteEditing} from './form-journeys.js';

export async function activityJourney(page, fixture, bridgeCalls) {
  const initiatives = new InitiativeRepository(fixture.adapter);
  const actions = new ActionRepository(fixture.adapter);
  await initiatives.open();
  await actions.open();
  async function link(path, quote, role = 'working-note') {
    const text = '# ' + path.slice(0, -3) + '\n\n' + quote;
    await writeFile(join(fixture.root, path), text);
    return {path, role, quote, fingerprint: fingerprint(text)};
  }
  const reference = await link('装修预算.md', '预算上限为 36 万元。', 'reference');
  const initial = (await initiatives.save({title: '办公室装修', goal: '下月完成新办公室交付',
    status: 'active', progress: '', sources: [reference]})).record;
  const first = await link('现场勘测.md', '核对会议室尺寸。');
  const second = await link('供应商沟通.md', '等待报价。');
  await utimes(join(fixture.root, reference.path), 50, 50);
  await utimes(join(fixture.root, first.path), 100, 100);
  await utimes(join(fixture.root, second.path), 200, 200);
  const initiativeId = initial.entityId;
  const task = (await actions.save({description: '核对设计图', initiativeId})).record;
  await actions.save({description: '安排施工进场', initiativeId});
  const record = (await initiatives.save({...initial, sources: [reference, first, second],
    progress: '已确认平面方案，等待施工报价。'}, initial)).record;
  await link('无关笔记.md', '无需复核。');
  await actions.save({description: '无关行动'});
  const open = async () => {
    await page.goto('https://notes.test/');
    await page.locator('[data-view=initiatives]').click();
    await page.locator(`#items [data-initiative-id="${initiativeId}"]`).click();
    await page.waitForFunction(() => !document.querySelector('#workspace-overview').disabled &&
      document.querySelector('#workspace-title').textContent === '办公室装修');
  };
  const activity = page.locator('#workspace-activity');
  const paths = () => page.locator('#workspace-notes button').evaluateAll(nodes => nodes.map(node => node.dataset.path));
  const offset = bridgeCalls.length;
  const outgoing = [];
  const monitor = request => { if (request.method() !== 'GET' || new URL(request.url()).origin !== 'https://notes.test') outgoing.push(request.url()); };
  page.on('request', monitor);
  try {
    await open();
    assert.equal(await activity.isVisible(), false);
    assert.deepEqual(await paths(), [second.path, first.path]);
    await page.locator('#workspace-notes button').filter({hasText: first.path}).click();
    await enterNoteEditing(page);
    await page.locator('#body').fill('会议室尺寸已复核。');
    await page.waitForFunction(() => document.querySelector('#save-state').textContent === '已保存到本地');
    await page.locator('#back').click();
    await page.locator(`#initiative-actions [data-action-id="${task.entityId}"]`).click();
    await page.locator('#action-status').selectOption('completed');
    await page.locator('#action-save').click();
    await closeSavedAction(page);
    await page.context().setOffline(true);
    await open();
    assert.equal(await page.evaluate(() => navigator.onLine), false);
    assert.equal(await page.locator('#workspace-progress').textContent(), record.progress);
    assert.match(await activity.innerText(), /1 篇工作笔记.*1 项行动/);
    assert.deepEqual(await paths(), [first.path, second.path]);
    assert.deepEqual(await page.locator('#initiative-actions button span:first-child').allTextContents(), ['安排施工进场']);
    await page.getByRole('button', {name: '打开参考资料：装修预算.md'}).click();
    await page.locator('#editor').waitFor({state: 'visible'});
    assert.match(await page.locator('#body').inputValue(), /预算上限为 36 万元/);
    await page.locator('#back').click();
    await activity.waitFor({state: 'visible'});
    assert.deepEqual((await initiatives.query({entityId: initiativeId})).actions[0], record);
    assert.match(await readFile(join(fixture.root, first.path), 'utf8'), /会议室尺寸已复核/);
    assert.equal((await actions.query({entityId: task.entityId})).actions[0].status, 'completed');
    await page.locator('#workspace-overview').click();
    await page.locator('#initiative-goal').fill('下月完成交付验收');
    await page.locator('#initiative-save').click();
    await page.locator('#initiative-drawer').waitFor({state: 'hidden'});
    assert.match(await activity.innerText(), /1 篇工作笔记.*1 项行动/);
    await page.locator('#workspace-overview').click();
    await page.locator('#initiative-progress').fill('已核对设计图，等待施工进场。');
    await page.locator('#initiative-save').click();
    await page.locator('#initiative-drawer').waitFor({state: 'hidden'});
    await open();
    assert.equal(await activity.isVisible(), false);
    assert.equal(await page.locator('#workspace-progress').textContent(), '已核对设计图，等待施工进场。');
    assert.deepEqual(bridgeCalls.slice(offset).filter(cmd => cmd.startsWith('ai')), []);
    assert.deepEqual(outgoing, []);
    console.log('PASS Initiative activity: unrelated changes ignored, linked edit and completion persisted, offline reopen and reference read, unchanged progress, zero AI or external requests');
  } finally {
    page.off('request', monitor);
    await page.context().setOffline(false);
  }
}
