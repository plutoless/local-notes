import assert from 'node:assert/strict';
import {mkdir, readFile, stat, utimes, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright';
import {safePath} from '../web/core.js';
import {storageFixture} from './action-adapter.js';

const evidence = process.env.RECENT_EVIDENCE_DIR || 'build/validation/recent-notes';
const assets = 'build/web';
const browser = await chromium.launch({headless: true, executablePath: process.env.CHROME_PATH});
const fixture = await storageFixture();
const {workspaceId} = await fixture.adapter('workspace');
const page = await browser.newPage({viewport: {width: 1180, height: 800}, deviceScaleFactor: 2, locale: 'zh-CN'});
const errors = [];
page.on('pageerror', error => errors.push(error.message));
page.setDefaultTimeout(8000);

try {
  await mkdir(evidence, {recursive: true});
  let failSave = false, holdScan = false;
  const scanned = Promise.withResolvers(), resume = Promise.withResolvers();
  await page.exposeFunction('bridge', async request => {
    try {
      if (request.cmd === 'metadata' && holdScan) {
        holdScan = false;
        const result = await fixture.adapter('metadata', request);
        scanned.resolve();
        await resume.promise;
        return result;
      }
      if (request.cmd !== 'read' && request.cmd !== 'save') return await fixture.adapter(request.cmd, request);
      if (request.workspaceId !== workspaceId) throw Error('Workspace changed');
      if (!safePath(request.path)) throw Error('Unsafe Note path');
      const path = join(fixture.root, request.path);
      const text = await readFile(path, 'utf8');
      if (request.cmd === 'read') return {text};
      if (failSave) throw Error('Injected save failure');
      if (text !== request.expected) throw Error('CONFLICT');
      await writeFile(path, request.text);
      return {};
    } catch (error) { return {error: error.message}; }
  });
  await page.addInitScript(() => {
    window.NotesNative = {request: async message => {
      const request = JSON.parse(message);
      window.nativeReply(request.id, await window.bridge(request));
    }};
  });
  const manifest = JSON.parse(await readFile(join(assets, 'asset-manifest.json'), 'utf8'));
  await page.route('https://notes.test/**', async route => {
    const name = new URL(route.request().url()).pathname.slice(1) || 'index.html';
    if (!Object.hasOwn(manifest, name)) return route.abort();
    await route.fulfill({body: await readFile(join(assets, name)), contentType: manifest[name]});
  });

  const now = Math.floor(Date.now() / 1000);
  async function create(path, text, age) {
    const file = join(fixture.root, path);
    await mkdir(join(file, '..'), {recursive: true});
    await writeFile(file, text);
    await utimes(file, now - age, now - age);
  }
  const meeting = 'Notes/展览筹备/装订方案/工作室周会记录.md', plan = 'reference.md';
  const capture = 'Notes/note-7ee9666b-ec19-4db5-a2a9-4b670cce8aa0.md';
  const source = '# 展览路线草案\n\n从面向街道的小厅开始，沿着窗边走到庭院。\n\n## 上午踏勘\n\n- 记录入口的自然光\n- 确认展柜与通道之间的距离';
  await create(meeting, '# 工作室周会\n\n周四带上第二版纸样，现场比较两种装订方式。', 1200);
  await create(plan, source, 3700);
  await create('Archive/样书.md', '# 样书校对清单\n\n图注、页码和索引需要一起复核。', 86000);
  await create(capture, '# 无标题\n\n一张地图能呈现多少层不同的时间？', 190000);
  const original = await stat(join(fixture.root, plan));
  const rows = page.locator('#items [data-path]');
  const row = path => page.locator(`#items [data-path="${path}"]`);
  const selected = path => page.waitForFunction(path => document.querySelector('#items [aria-current=true]')?.dataset.path === path, path);
  const recent = page.getByRole('button', {name: '最近笔记', exact: true});
  const body = page.getByLabel('笔记正文', {exact: true});
  await page.goto('https://notes.test/');
  await page.locator('[data-view=notes]').click();
  await page.getByLabel('归档范围', {exact: true}).selectOption('only');
  await page.waitForFunction(() => document.querySelector('#library-page').textContent.includes('已索引：1'));
  await page.screenshot({path: join(evidence, 'library-entry.png')});
  await recent.press('Enter');
  await page.waitForFunction(() => document.querySelectorAll('#items [data-path]').length === 4);
  assert.deepEqual(await rows.evaluateAll(nodes => nodes.map(n => n.dataset.path)), [meeting, plan, 'Archive/样书.md', capture]);
  assert.equal(await row(capture).getAttribute('title'), capture);
  assert.equal(await row(meeting).getAttribute('title'), meeting);
  await page.screenshot({path: join(evidence, 'recent-overview.png')});
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.path), meeting);
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.path), plan);
  await page.keyboard.press('Enter');
  await selected(plan);
  await page.waitForFunction(() => document.activeElement.id === 'mode');
  const back = page.getByRole('button', {name: '返回：最近笔记', exact: true});
  await back.waitFor();
  assert.equal(await rows.first().getAttribute('data-path'), meeting, 'reading does not promote a Note');
  assert.equal((await stat(join(fixture.root, plan))).mtimeMs, original.mtimeMs);
  assert.equal(await readFile(join(fixture.root, plan), 'utf8'), source);
  await page.keyboard.press('Enter');
  await body.waitFor();
  for (const [width, height] of [[1180, 800], [760, 640], [380, 580]]) {
    await page.setViewportSize({width, height});
    const left = await row(plan).boundingBox(), right = await body.boundingBox();
    assert.ok(left && right && left.x + left.width <= right.x && right.x + right.width <= width + 1);
    assert.equal(await page.evaluate(() => ['html', 'main', '.collection', '#items'].every(selector => {
      const element = document.querySelector(selector);
      return element.scrollWidth <= element.clientWidth + 1;
    })), true, 'panes fit at ' + width);
    const pathFits = await row(meeting).locator('small').first().evaluate(node =>
      node.scrollWidth <= node.clientWidth + 1 && node.scrollHeight <= node.clientHeight + 1);
    assert.ok(pathFits, 'the full Note path remains readable at ' + width);
    await page.screenshot({path: join(evidence, 'recent-' + width + '.png')});
  }
  await page.setViewportSize({width: 760, height: 640});
  const edit = (await body.inputValue()) + '\n- 补拍庭院的全景';
  failSave = true;
  await body.fill(edit);
  await row(meeting).click();
  await page.getByRole('button', {name: '保存并离开', exact: true}).click();
  await page.getByRole('alert').filter({hasText: '保存尚未完成'}).waitFor();
  await page.screenshot({path: join(evidence, 'recent-save-error.png')});
  await page.getByRole('button', {name: '继续编辑', exact: true}).click();
  await selected(plan);
  assert.equal(await body.inputValue(), edit);
  assert.equal(await readFile(join(fixture.root, plan), 'utf8'), source);
  await page.getByRole('button', {name: '关闭提示'}).click();

  // Snapshot the first scan before the second external save reaches disk.
  const notify = path => page.evaluate(detail => window.dispatchEvent(new CustomEvent('reference-change', {detail})), {workspaceId, path});
  holdScan = true;
  await create('Notes/确认.md', '# 确认印刷时间', 100);
  await notify('Notes/确认.md');
  await Promise.race([scanned.promise, delay(8000, null, {ref: false}).then(() => assert.fail('metadata scan not started'))]);
  await create('Notes/报价.md', '# 更新报价单', 50);
  await notify('Notes/报价.md');
  resume.resolve();
  await row('Notes/报价.md').waitFor();
  await row('Notes/确认.md').waitFor();
  await selected(plan);
  assert.equal(await body.inputValue(), edit, 'external saves never replace the active draft');
  failSave = false;
  await row(meeting).press('Enter');
  await page.getByRole('button', {name: '保存并离开', exact: true}).click();
  await selected(meeting);
  const saved = '# 展览路线草案\n\n' + edit;
  assert.equal(await readFile(join(fixture.root, plan), 'utf8'), saved);
  await page.waitForFunction(path => document.querySelector('#items [data-path]')?.dataset.path === path, plan);
  await row(plan).press('Enter');
  await selected(plan);
  await page.locator('#reading').getByText('补拍庭院的全景').waitFor();
  await back.click();
  await page.waitForFunction(path => document.activeElement.dataset.path === path, plan);
  await page.getByRole('button', {name: '返回笔记库', exact: true}).click();
  assert.equal(await page.getByLabel('归档范围', {exact: true}).inputValue(), 'only');
  await create('Notes/手记.md', '# 排版手记\n\n记录第一版样书的修改意见。', 200000);
  await page.reload();
  await page.locator('[data-view=notes]').click();
  await recent.click();
  await row('Notes/手记.md').waitFor();
  await row(plan).press('End');
  await page.keyboard.press('Enter');
  await selected('Notes/手记.md');
  await page.waitForFunction(() => document.activeElement.id === 'mode');
  const last = await row('Notes/手记.md').boundingBox();
  assert.ok(last.y >= 0 && last.y + last.height <= 640, 'opening the last Note keeps the current row in view');
  await row(plan).click();
  await page.locator('#reading').getByText('补拍庭院的全景').waitFor();
  assert.equal(await readFile(join(fixture.root, plan), 'utf8'), saved);
  assert.deepEqual(errors, []);
  console.log('PASS Recent Notes: unfiltered order, read-only open, keyboard, narrow editing, failed save, two external changes, retry, return and disk reload');
} catch (error) {
  console.error(errors);
  await page.screenshot({path: join(evidence, 'failure.png')});
  throw error;
} finally { await browser.close(); await fixture.close(); }
