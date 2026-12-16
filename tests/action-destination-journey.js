import assert from 'node:assert/strict';
import {ActionRepository} from '../web/actions.js';
import {InitiativeRepository, allRecords} from '../web/initiatives.js';
import {closeSavedAction} from './form-journeys.js';

export async function destinationJourney(page, fixture) {
  const initiatives = new InitiativeRepository(fixture.adapter), actions = new ActionRepository(fixture.adapter);
  await initiatives.open(); await actions.open();
  const add = async (title, status = 'active') => (await initiatives.save({title, status, goal: '', progress: ''})).record;
  const source = await add('发布准备'), later = await add('后续跟进', 'later');
  const first = await add('旧版发布'), second = await add('文档维护'), third = await add('旧版迁移');
  const task = (await actions.save({description: '核对发布说明', initiativeId: source.entityId})).record;
  async function endBehindIndex(target) {
    fixture.fail((cmd, args) => cmd === 'actionWrite' && args.path === `initiatives/${target.entityId}.json`, 2);
    await assert.rejects(initiatives.save({...target, status: 'ended'}, target), /recovery pending/);
    assert.equal((await initiatives.query({entityId: target.entityId})).actions[0].status, 'active');
  }
  async function checkGuidance(message, name) {
    assert.ok(await message.evaluate(node => {
      const bounds = node.getBoundingClientRect(), body = node.closest('.ui-drawer-body').getBoundingClientRect();
      return bounds.top >= body.top && bounds.bottom <= body.bottom;
    }), 'Guidance must be visible without scrolling');
    await page.screenshot({path: `build/validation/186/${name}.png`});
  }
  await page.reload();
  await page.getByRole('button', {name: '全部行动', exact: true}).click();
  await page.locator('#action-new').click();
  const input = page.locator('#action-description'), select = page.locator('#action-initiative');
  const submit = page.locator('#action-save'), failed = page.locator('#action-save-state[data-state=failed] p');
  await input.fill('检查安装步骤');
  await page.locator('#action-options summary').click();
  await select.selectOption(first.entityId);
  await page.locator('#action-due').fill('2027-01-10');
  await endBehindIndex(first);
  await submit.click(); await failed.waitFor();
  assert.match(await failed.innerText(), /已结束.*独立行动.*改选/);
  assert.equal(await input.inputValue(), '检查安装步骤');
  assert.equal(await page.locator('#action-due').inputValue(), '2027-01-10');
  assert.equal(await select.inputValue(), first.entityId);
  assert.deepEqual(await allRecords(actions), [task]);
  await checkGuidance(failed, 'new-action');
  await select.selectOption(later.entityId);
  await submit.click(); await page.locator('#action-save-state[data-state=saved]').waitFor();
  const [created] = await actions.recoverMembers(later.entityId);
  assert.equal(created.dueDate, '2027-01-10');
  await input.fill('核对安装步骤和示例');
  await select.selectOption(second.entityId);
  await initiatives.remove(second);
  await submit.click(); await failed.waitFor();
  assert.match(await failed.innerText(), /不可用.*独立行动/);
  assert.equal(await input.inputValue(), '核对安装步骤和示例');
  assert.equal(await select.inputValue(), second.entityId);
  assert.deepEqual(await actions.history(created.entityId), [created]);
  await checkGuidance(failed, 'reassign');
  await select.selectOption('');
  await submit.click(); await page.locator('#action-save-state[data-state=saved]').waitFor();
  await closeSavedAction(page);

  await page.locator('[data-view=initiatives]').click();
  await page.locator(`#items [data-initiative-id="${source.entityId}"]`).click();
  await page.locator('#workspace-overview').click();
  await page.locator('#initiative-progress').fill('保存迁移计划');
  await page.locator('#initiative-status').selectOption('ended');
  const decision = page.locator(`#initiative-decisions select[data-action="${task.entityId}"]`);
  await decision.selectOption('move:' + third.entityId);
  await endBehindIndex(third);
  await page.locator('#initiative-save').click();
  const blocked = page.locator('#initiative-save-state[data-state=failed] p');
  await blocked.waitFor();
  assert.match(await blocked.innerText(), /尚未结束.*旧版迁移.*已结束.*改选/);
  assert.equal(await decision.inputValue(), 'move:' + third.entityId);
  assert.equal(await page.locator('#initiative-progress').inputValue(), '保存迁移计划');
  assert.deepEqual(await actions.history(task.entityId), [task]);
  assert.deepEqual((await initiatives.query({entityId: source.entityId})).actions, [source]);
  await checkGuidance(blocked, 'transfer');
  await decision.selectOption('move:' + later.entityId);
  await page.locator('#initiative-save').click();
  await page.locator('#initiative-drawer').waitFor({state: 'hidden'});
  await page.reload();
  await page.getByRole('button', {name: '全部行动', exact: true}).click();
  await page.locator(`#items [data-entity-id="${created.entityId}"]`).waitFor();
  await initiatives.open(); await actions.open();
  const ended = (await initiatives.query({entityId: source.entityId})).actions[0];
  assert.equal(ended.status, 'ended');
  assert.equal(ended.progress, '保存迁移计划');
  const records = await allRecords(actions);
  assert.equal(records.length, 2);
  assert.equal(records.find(item => item.entityId === task.entityId).initiativeId, later.entityId);
  const edited = records.find(item => item.entityId === created.entityId);
  assert.equal(edited.initiativeId, null);
  assert.equal(edited.description, '核对安装步骤和示例');
  console.log('PASS destination refusals preserved Action and Initiative inputs, retry to Later/independent and reload');
}
