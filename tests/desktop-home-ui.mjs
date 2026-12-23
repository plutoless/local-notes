import assert from 'node:assert/strict';
import {mkdir, readFile, utimes, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {chromium} from 'playwright';
import {closeSavedAction} from './form-journeys.js';
import {ActionRepository, dailyPlan, localDay, planToday, leaveUnplanned} from '../web/actions.js';
import {storageFixture} from './action-adapter.js';
import {installNotePreview} from './note-preview.js';

const evidence = process.env.HOME_EVIDENCE_DIR || 'build/validation/desktop-home';
const browser = await chromium.launch({headless: true, executablePath: process.env.CHROME_PATH});
const fixture = await storageFixture();
const errors = [];
const route = 'reference.md';
const source = '# 展览路线草案\n\n从沿街的小厅开始，穿过长廊走到庭院。';
const other = '# 装订试样\n\n比较两种锁线装订的展开效果。';
const first = '核对展签与展品编号';
const action = '确认开幕日的讲解安排';
const added = '补拍庭院的全景';
let page, restarted;
async function launch(storage) {
  page = await browser.newPage({viewport: {width: 1180, height: 800}, deviceScaleFactor: 2, locale: 'zh-CN'});
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  await page.clock.install({time: new Date(2026, 5, 12, 15, 0)});
  await installNotePreview(page, storage);
  await page.goto('https://notes.test/');
  await page.getByRole('heading', {name: '最近笔记', exact: true}).waitFor();
  await page.locator('#items [data-path="reference.md"]').waitFor();
}
const shot = name => page.screenshot({path: join(evidence, name + '.png')});
try {
  await mkdir(evidence, {recursive: true});
  await writeFile(join(fixture.root, route), source);
  const yesterday = new Date(Date.now() - 86400000);
  await utimes(join(fixture.root, route), yesterday, yesterday);
  await writeFile(join(fixture.root, '试样.md'), other);
  const repository = new ActionRepository(fixture.adapter);
  await repository.open();
  const day = localDay(new Date(2026, 5, 12));
  const initial = (await planToday(repository, (await repository.save({description: first, status: 'in-progress'})).record, day)).record;
  await repository.save({description: '待安排的旧行动', focusPosition: 0});
  await repository.save({description: action});
  await launch(fixture);
  const rows = page.locator('#items [data-path]');
  const sidebar = page.getByRole('region', {name: '今天', exact: true});
  const all = sidebar.getByRole('button', {name: '全部行动', exact: true});
  await sidebar.getByText(first, {exact: true}).waitFor();
  assert.equal(await sidebar.getByRole('listitem').count(), 1);
  assert.deepEqual(await rows.evaluateAll(list => list.map(n => n.dataset.path)), ['试样.md', route]);
  const left = await rows.first().boundingBox(), right = await sidebar.boundingBox();
  assert.ok(left.width > right.width && left.x + left.width <= right.x, 'Today sits to the right of Recent Notes');
  await shot('home');
  for (const [width, height] of [[760, 640], [380, 580]]) {
    await page.setViewportSize({width, height});
    assert.ok(await page.evaluate(() => ['html', '.collection', '#today-sidebar'].every(selector => {
      const node = document.querySelector(selector);
      return node.scrollWidth <= node.clientWidth + 1;
    })), 'no horizontal clipping at ' + width);
    const list = await rows.first().boundingBox(), target = await all.boundingBox();
    const pane = await page.locator('.collection').boundingBox();
    assert.ok(list.y + list.height <= pane.y + pane.height + 1, 'first Note is visible at ' + width);
    assert.ok(target.x >= 0 && target.x + target.width <= width && target.y + target.height <= height);
    const nav = page.getByRole('navigation', {name: '主导航'});
    assert.deepEqual(await nav.getByRole('button').allInnerTexts(), ['首页','今天','笔记库','收藏','行动','事项','整理','同步检查']);
    assert.ok(await nav.evaluate(node => node.getBoundingClientRect().bottom <= node.closest('aside').getBoundingClientRect().bottom + 1));
    await shot('home-' + width);
  }
  await rows.last().focus();
  await page.keyboard.press('Tab');
  assert.ok(await all.evaluate(node => document.activeElement === node), 'Tab reaches All Actions after the list');
  await page.keyboard.press('Enter');
  await page.locator('#items button').filter({hasText: action}).press('Enter');
  await page.getByText('今天与历史', {exact: true}).press('Enter');
  await page.getByRole('button', {name: '加入今天', exact: true}).press('Enter');
  await page.getByRole('button', {name: '移出今天', exact: true}).waitFor();
  await closeSavedAction(page);
  assert.deepEqual((await dailyPlan(repository, day)).today.map(item => item.description), [first, action]);
  await page.locator('#action-filter').selectOption('completed');
  const home = page.getByRole('button', {name: '首页', exact: true});
  await home.press('Enter');
  await sidebar.getByText(action, {exact: true}).waitFor();
  await all.press('Enter');
  await page.locator('#items [data-entity-id]').filter({hasText: action}).waitFor();
  assert.equal(await page.locator('#action-filter').inputValue(), '', 'All Actions clears a previous status filter');
  await home.press('Enter');
  await sidebar.getByText(action, {exact: true}).waitFor();
  await rows.first().focus();
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.path), route);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement.id === 'mode');
  await page.keyboard.press('Enter');
  const body = page.getByLabel('笔记正文', {exact: true});
  await body.waitFor();
  assert.equal(await sidebar.isVisible(), false);
  for (const [width, height] of [[380, 580], [1180, 800]]) {
    await page.setViewportSize({width, height});
    const list = await rows.last().boundingBox(), editor = await body.boundingBox();
    assert.ok(list && editor && list.x + list.width <= editor.x && editor.x + editor.width <= width + 1);
    await shot('editing-' + width);
  }
  await leaveUnplanned(repository, initial);
  await body.fill(await body.inputValue() + '\n\n' + added);
  await page.getByRole('button', {name: '返回：最近笔记', exact: true}).press('Enter');
  await page.getByRole('button', {name: '保存并离开', exact: true}).press('Enter');
  await sidebar.getByText(action, {exact: true}).waitFor();
  assert.equal(await sidebar.getByRole('listitem').count(), 1, 'return from editing reads the changed plan');
  await page.waitForFunction(path => document.activeElement.dataset.path === path, route);
  assert.equal(await readFile(join(fixture.root, route), 'utf8'), source + '\n\n' + added);
  assert.equal(await readFile(join(fixture.root, '试样.md'), 'utf8'), other);
  assert.equal(await sidebar.getByRole('button', {name: '查看今天'}).count(), 0);
  await shot('returned');
  await page.close();
  for (let i = 0; i < 8; i++) {
    await repository.save({description: '核对展厅 ' + (i + 1), plannedDate: day, focusPosition: 20 + i});
  }
  restarted = fixture.connect();
  await launch({adapter: restarted.adapter, root: fixture.root});
  await page.locator('#items [data-path]').first().filter({hasText: added}).waitFor();
  const reopened = page.getByRole('region', {name: '今天', exact: true});
  await reopened.getByText(action, {exact: true}).waitFor();
  assert.equal(await reopened.getByRole('listitem').count(), 7);
  assert.equal(await reopened.getByText('核对展厅 7', {exact: true}).count(), 0);
  await shot('more');
  await reopened.getByRole('button', {name: '查看今天', exact: true}).press('Enter');
  await page.locator('.home-tools').getByRole('heading', {name: '今天', exact: true}).waitFor();
  await page.locator('#items').getByText(action, {exact: true}).waitFor();
  await page.getByRole('button', {name: '首页', exact: true}).press('Enter');
  await reopened.getByText(action, {exact: true}).waitFor();
  await page.clock.fastForward('09:01:00');
  await reopened.getByText('今天还没有安排行动。', {exact: true}).waitFor();
  assert.equal((await dailyPlan(repository, day)).today[0].description, action, 'midnight does not rewrite yesterday');
  assert.deepEqual(errors, []);
  console.log('PASS Desktop home: initial layout, narrow keyboard navigation, All Actions selection, editing, return, disk readback and midnight');
} catch (error) {
  if (page && !page.isClosed()) await shot('failure');
  console.error(errors);
  throw error;
} finally {
  await browser.close();
  await restarted?.close();
  await fixture.close();
}
