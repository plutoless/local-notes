import assert from 'node:assert/strict';
import {ActionRepository, dailyPlan} from '../web/actions.js';
import {InitiativeRepository} from '../web/initiatives.js';
import {closeSavedAction} from './form-journeys.js';

export async function dailyPlanJourney(page, fixture) {
  const day = '2026-12-18';
  await page.clock.setFixedTime(new Date(2026, 11, 18, 0, 15));
  await page.setViewportSize({width: 1180, height: 840});
  const actions = new ActionRepository(fixture.adapter), initiatives = new InitiativeRepository(fixture.adapter);
  await actions.open();
  await initiatives.open();
  const initiative = (await initiatives.save({title:'冬季展览', goal:'完成布展', progress:'展品清单已确认', status:'active'})).record;
  const seed = async fields => (await actions.save(fields)).record;
  const listed = await seed({description:'核对展品清单', initiativeId:initiative.entityId, status:'in-progress', focusPosition:7});
  const dropped = await seed({description:'整理参考图片', focusPosition:2});
  const independent = await seed({description:'预约取件', dueDate:'2026-12-20'});
  const initiativeAction = await seed({description:'校对展签', initiativeId:initiative.entityId});
  await seed({description:'今天到期但尚未选择', dueDate:day});
  const today = page.locator('[data-focus-section="priorities"]');
  const toPlan = page.locator('[data-focus-section="toPlan"]');
  const titles = section => section.locator('h3').allTextContents();
  const openToday = async () => {
    await page.locator('nav [data-view=focus]').click();
    await page.locator('.plan-day').getByText(day, {exact:true}).waitFor();
  };
  const manage = async (section, action, label) => {
    const card = section.locator('.card').filter({hasText:action.description});
    await card.locator('summary').click();
    await card.getByRole('button', {name:label, exact:true}).click();
  };
  for (let i = 0; i < 2; i++) {
    await page.reload();
    await openToday();
    await toPlan.getByText(listed.description, {exact:true}).waitFor();
    assert.deepEqual(await titles(today), []);
    assert.deepEqual(await titles(toPlan), [dropped.description, listed.description]);
  }
  await page.screenshot({path:'build/to-plan.png'});
  await manage(toPlan, dropped, '暂不安排');
  await toPlan.getByText(dropped.description, {exact:true}).waitFor({state:'detached'});
  await manage(toPlan, listed, '加入今天');
  await today.getByText(listed.description, {exact:true}).waitFor();
  await page.locator('.home-tools').getByRole('button', {name:'全部行动'}).click();
  for (const action of [independent, initiativeAction]) {
    await page.locator('.action-list-row').filter({hasText:action.description}).click();
    await page.locator('#action-drawer[open]').waitFor();
    const control = page.locator('#action-focus');
    if (!await control.isVisible()) await page.getByText('今天与历史', {exact:true}).click();
    await page.getByRole('button', {name:'加入今天', exact:true}).click();
    await page.getByRole('button', {name:'移出今天', exact:true}).waitFor();
    await closeSavedAction(page);
  }
  await page.locator('.action-list-row').filter({hasText:dropped.description}).waitFor();
  await page.screenshot({path:'build/all-actions.png'});
  await page.locator('#action-filter').selectOption('completed');
  await openToday();
  assert.deepEqual(await titles(today), [listed.description, independent.description, initiativeAction.description]);
  await manage(today, independent, '上移');
  await today.locator('h3').first().getByText(independent.description, {exact:true}).waitFor();
  await page.locator('.home-tools').getByRole('button', {name:'全部行动'}).click();
  await page.locator('.action-list-row').filter({hasText:dropped.description}).waitFor();
  assert.equal(await page.locator('#action-filter').inputValue(), '');
  const expected = [independent, listed, initiativeAction];
  for (let i = 0; i < 2; i++) {
    await page.reload();
    await openToday();
    await today.getByText(listed.description, {exact:true}).waitFor();
    assert.deepEqual(await titles(today), expected.map(a => a.description));
    assert.deepEqual(await titles(toPlan), []);
  }
  await page.screenshot({path:'build/today.png'});
  await page.setViewportSize({width:760, height:780});
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({path:'build/today-narrow.png'});
  const reopened = new ActionRepository(fixture.adapter);
  await reopened.open();
  const plan = await dailyPlan(reopened, day);
  assert.deepEqual(plan.today.map(a => a.entityId), expected.map(a => a.entityId));
  for (const [i, record] of plan.today.entries()) {
    const original = expected[i];
    assert.equal(record.plannedDate, day);
    assert.equal(record.status, original.status);
    assert.equal(record.dueDate, original.dueDate);
    assert.equal(record.initiativeId, original.initiativeId);
    const history = await reopened.history(record.entityId);
    assert.equal(history.length, i === 0 ? 3 : 2);
    assert.deepEqual(history.find(a => a.revision === original.revision), original);
  }
  // Expand three independent groups, then get back to the same row through
  // the drawer and to the preceding page when the final row is dismissed.
  await page.setViewportSize({width:1180, height:840});
  for (const [prefix, plannedDate, count] of [
    ['待定', null, 8], ['昨天', '2026-12-17', 8], ['早先', '2026-12-16', 100]
  ]) {
    for (let i = 1; i <= count; i++) await seed({description:prefix + i, plannedDate, focusPosition:i});
  }
  await page.reload();
  await openToday();
  const yesterday = page.getByRole('region', {name:'昨天未完成'});
  const earlier = page.getByRole('region', {name:'更早未完成'});
  const focused = description => page.waitForFunction(name =>
    document.activeElement?.getAttribute('aria-label') === '打开行动：' + name, description);
  const press = async (section, name, description) => {
    await section.getByRole('button', {name, exact:true}).press('Enter');
    await focused(description);
  };
  await earlier.getByText('早先1', {exact:true}).waitFor();
  for (const section of [toPlan, yesterday, earlier]) assert.equal((await titles(section)).length, 7);
  await press(toPlan, '展开更多（待安排）', '待定8');
  await press(yesterday, '展开更多（昨天未完成）', '昨天8');
  await press(earlier, '展开更多（更早未完成）', '早先8');
  await press(earlier, '展开更多（更早未完成）', '早先58');
  await press(earlier, '下一页', '早先100');
  assert.deepEqual(await titles(earlier), ['早先100']);
  assert.equal(await earlier.locator('time').innerText(), '计划于 2026-12-16');
  await page.keyboard.press('Enter');
  await page.locator('#action-drawer[open]').waitFor();
  await closeSavedAction(page);
  await focused('早先100');
  await press(earlier, '上一页', '早先1');
  await press(earlier, '下一页', '早先100');
  await manage(earlier, {description:'早先100'}, '暂不安排');
  await focused('早先99');
  assert.equal((await titles(earlier)).length, 99);
  assert.equal((await titles(toPlan)).length, 8);
  assert.equal((await titles(yesterday)).length, 8);
  assert.deepEqual(await titles(today), expected.map(a => a.description));
  console.log('PASS: bounded planning groups, independent expansion, keyboard paging, drawer return and empty last page.');
  console.log('PASS: ordered To Plan upgrade, All Actions selection, reorder, two reloads and confirmed revision readback.');
}
