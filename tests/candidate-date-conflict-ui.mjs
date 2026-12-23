import {openFullWorkspace} from './packaged-page.js';
import assert from 'node:assert/strict';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {chromium} from 'playwright';
import {ActionRepository} from '../web/actions.js';
import {storageFixture} from './action-adapter.js';
import {commitment, unrelated, friday, monday, selected, notes, quoteAdapter, writeQuoteNotes} from './quote-date-fixture.js';

const output = 'build/validation/205';
await mkdir(output, {recursive: true});
const browser = await chromium.launch({headless: true, executablePath: process.env.CHROME_PATH});
try {
  for (const dueDate of [monday.date, null]) await reviewQuote(dueDate);
  await reviewQuote(monday.date, true);
} finally { await browser.close(); }

async function reviewQuote(dueDate, defer = false) {
  const fixture = await storageFixture();
  const adapter = quoteAdapter(fixture.root, fixture.adapter);
  const page = await browser.newPage({viewport: {width: 1280, height: 960}, deviceScaleFactor: 2});
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  try {
    await writeQuoteNotes(fixture.root);
    await page.exposeFunction('bridge', async request => {
      if (request.cmd === 'aiSettings') return {configured: true, address: 'http://127.0.0.1/controlled', model: 'fixture'};
      try { return await adapter(request.cmd, request); }
      catch (error) { return {error: error.message}; }
    });
    await page.addInitScript(() => {
      window.NotesNative = {request: async message => {
        const request = JSON.parse(message);
        window.nativeReply(request.id, await window.bridge(request));
      }};
    });
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== 'https://notes.test') return route.abort();
      const name = url.pathname.slice(1) || 'index.html';
      await route.fulfill({body: await readFile(join('build/web', name)),
        contentType: name.endsWith('.js') ? 'text/javascript' : name.endsWith('.css') ? 'text/css' : 'text/html'});
    });
    const organize = () => page.locator('[data-view=organize]').click();
    await openFullWorkspace(page);
    await organize();
    const card = page.getByRole('article', {name: '建议：' + commitment, exact: true});
    const check = path => page.locator('#ai-selection label').filter({hasText: path}).locator('input').check();
    const send = async () => {
      await page.locator('#ai-preview').click();
      await page.locator('#ai-send').click();
    };
    const draft = '给星河发送核对后的报价单';
    await check(friday.path);
    let originalId;
    if (dueDate) {
      await send();
      await card.waitFor();
      originalId = await card.getAttribute('data-candidate');
      assert.equal(await card.locator('input[type=date]').inputValue(), friday.date);
      await card.getByText('确认前编辑建议', {exact: true}).click();
      if (defer) {
        await card.getByLabel('编辑建议', {exact: true}).fill('给星河发送修订报价单');
        await card.getByRole('button', {name: /^留待以后：/}).click();
        await card.getByText('处理决定：留待以后，已保存', {exact: true}).waitFor();
        const details = card.locator('details').filter({hasText: '确认前编辑建议'});
        if (!await details.evaluate(n => n.open)) await details.locator('summary').click();
      }
      await card.getByLabel('编辑建议', {exact: true}).fill(draft);
    }
    await check(monday.path);
    await send();
    const other = page.getByRole('article', {name: '建议：' + unrelated, exact: true});
    await other.waitFor();
    await card.waitFor();
    if (dueDate) {
      assert.equal(await card.getAttribute('data-candidate'), originalId);
      assert.equal(await card.getByLabel('编辑建议', {exact: true}).inputValue(), draft);
      assert.equal(await card.locator('input[type=date]').inputValue(), '');
      await page.reload();
      await organize();
      await card.waitFor();
      if (defer) {
        await card.getByText('处理决定：留待以后，已保存', {exact: true}).waitFor();
        await card.getByText('保存的建议：给星河发送修订报价单', {exact: true}).waitFor();
      }
      assert.equal(await card.getByLabel('编辑建议', {exact: true}).inputValue(), draft);
    }
    assert.equal(await page.locator('[data-candidate]').count(), 2);
    const input = card.locator('input[type=date]');
    const choice = date => card.getByRole('button', {name: new RegExp(date)});
    const confirm = card.getByRole('button', {name: /^确认此建议：/});
    assert.equal(await input.inputValue(), '');
    assert.equal(await other.locator('input[type=date]').inputValue(), monday.date);
    for (const {path, quote, date} of selected) {
      const figure = card.locator('figure').filter({hasText: path});
      assert.equal(await figure.locator('blockquote').textContent(), quote);
      assert.equal(await figure.locator('time').getAttribute('datetime'), date);
      assert.equal(await choice(date).getAttribute('aria-pressed'), 'false');
    }
    async function compare(width, name) {
      await page.setViewportSize({width, height: 960});
      await card.evaluate(el => el.scrollIntoView({block: 'start'}));
      const [a, b] = await card.locator('figure').evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().toJSON()));
      assert.equal(a.top, b.top);
      assert.ok(a.right <= b.left);
      assert.equal(await card.evaluate(n => n.scrollWidth <= n.clientWidth), true);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await page.screenshot({path: join(output, (defer ? 'deferred-' : '') + name + '.png')});
    }
    if (dueDate) {
      await compare(1280, 'conflict');
      await compare(820, 'narrow');
      await page.setViewportSize({width: 1280, height: 960});
      await choice(friday.date).click();
      assert.equal(await input.inputValue(), friday.date);
      await choice(dueDate).click();
      assert.equal(await input.inputValue(), dueDate);
      await compare(1280, 'selected');
      fixture.fail((cmd, args) => cmd === 'actionWrite' && JSON.parse(args.text).review?.state === 'done');
      await confirm.click();
      await card.getByText(/处理决定：确认，待恢复/).waitFor();
    } else {
      const changed = notes.get(friday.path).replace(friday.quote, '报价单暂停发送。');
      await writeFile(join(fixture.root, friday.path), changed);
      await confirm.click();
      await card.locator('.candidate-error').filter({hasText: friday.path}).waitFor();
      const actions = new ActionRepository(fixture.adapter);
      await actions.open();
      assert.equal((await actions.query()).actions.length, 0);
      assert.equal(await readFile(join(fixture.root, friday.path), 'utf8'), changed);
      await compare(1280, 'changed');
      await writeFile(join(fixture.root, friday.path), notes.get(friday.path));
      await choice(friday.date).click();
      await card.getByRole('button', {name: '清除日期'}).click();
      assert.equal(await input.inputValue(), '');
      await confirm.click();
      await card.getByText(/处理决定：确认，已保存/).waitFor();
    }
    await page.reload();
    await organize();
    await card.getByText(/处理决定：确认，已保存/).waitFor();
    await card.getByText('行动截止日期：' + (dueDate || '未设置'), {exact: true}).waitFor();
    await compare(1280, dueDate ? 'recovered' : 'undated');
    const actions = new ActionRepository(fixture.adapter);
    await actions.open();
    const records = (await actions.query()).actions;
    assert.equal(records.length, 1);
    assert.equal(records[0].dueDate, dueDate);
    assert.equal(records[0].description, dueDate ? draft : commitment);
    assert.equal((await actions.history(records[0].entityId)).length, 1);
    await page.locator('[data-view=focus]').click();
    await page.getByRole('button', {name: '全部行动', exact: true}).click();
    await page.locator(`button[data-entity-id="${records[0].entityId}"]`).click();
    for (const {path, quote} of selected) {
      await page.getByRole('button', {name: '打开来源：' + path, exact: true}).click();
      await page.locator('#reading').getByText(quote, {exact: false}).waitFor();
      await page.locator('#back').click();
    }
    for (const [path, text] of notes) assert.equal(await readFile(join(fixture.root, path), 'utf8'), text);
    assert.deepEqual(errors, []);
    console.log('PASS', defer ? 'deferred' : 'direct', dueDate || 'undated', 'one Action after reload, both source routes, unchanged Markdown');
  } catch (error) {
    await page.screenshot({path: join(output, 'failure.png')});
    throw error;
  } finally { await page.close(); await fixture.close(); }
}
