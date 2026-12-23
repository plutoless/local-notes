import {openFullWorkspace} from './packaged-page.js';
import assert from 'node:assert/strict';
import {mkdir, readFile} from 'node:fs/promises';
import {chromium} from 'playwright';
import {progressFixture, current, approved, proposal, excluded} from './progress-fixture.js';

const evidence = 'build/validation/203';
await mkdir(evidence, {recursive:true});
const manifest = JSON.parse(await readFile('build/web/asset-manifest.json', 'utf8'));
const browser = await chromium.launch({headless:true, executablePath:process.env.CHROME_PATH});
const s = await progressFixture();
try {
  const page = await browser.newPage({viewport:{width:1180, height:840}, deviceScaleFactor:2});
  const errors = [], calls = [], leaves = [];
  let writeGate;
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url()), name = url.pathname.slice(1) || 'index.html';
    if (url.origin !== 'https://notes.test' || !Object.hasOwn(manifest, name)) return route.abort();
    await route.fulfill({body:await readFile('build/web/' + name), contentType:manifest[name]});
  });
  await page.exposeFunction('bridge', async request => {
    calls.push(request.cmd);
    if (request.cmd === 'leaveResult') { leaves.push([request.token, request.allowed]); return {}; }
    if (request.cmd === 'actionWrite' && request.expectedRevision && writeGate) {
      writeGate.started.resolve();
      await writeGate.release.promise;
    }
    try { return await s.adapter(request.cmd, request); }
    catch (error) { return {error:error.message, code:error.code}; }
  });
  await page.addInitScript(() => { window.NotesNative = {request:async message => {
    const request = JSON.parse(message);
    window.nativeReply(request.id, await window.bridge(request));
  }}; });
  const open = async () => {
    await page.locator('nav [data-view="initiatives"]').click();
    await page.locator('#items [data-initiative-id]').filter({hasText:'展厅改造'}).click();
    await page.locator('#progress-start').waitFor();
    await page.waitForFunction(() => !document.querySelector('#workspace-overview').disabled);
  };
  const dialog = page.locator('#progress-review');
  const decision = page.locator('#task-leave-decision');
  const focused = node => node.evaluate(element => document.activeElement === element);
  const choose = async name => {
    await decision.getByRole('button', {name, exact:true}).click();
    await page.waitForFunction(async () => !(await import('/presentation.js')).taskLeavePending());
  };
  const button = name => dialog.getByRole('button', {name, exact:true});
  const capture = name => page.screenshot({path:evidence + '/' + name + '.png', animations:'disabled'});
  const preview = async () => {
    await page.locator('#progress-start').click();
    await dialog.getByRole('checkbox', {name:'预算.md'}).uncheck();
    const body = JSON.parse(await dialog.locator('pre').textContent());
    for (const text of excluded) assert.ok(!JSON.stringify(body).includes(text), text);
    return body;
  };
  const send = async body => {
    const count = s.service.requests.length;
    await button('发送并拟稿').click();
    await dialog.getByLabel('建议进展').waitFor();
    assert.equal(s.service.requests.length, count + 1);
    assert.deepEqual(s.service.requests.at(-1), body);
    assert.equal(await dialog.getByLabel('建议进展').inputValue(), proposal);
    assert.equal(await dialog.locator('.progress-current').innerText(), current);
    assert.match(await dialog.innerText(), /展厅宽 12 米/);
    assert.ok(!(await dialog.innerText()).includes('预算不得发送'));
  };
  try {
    await openFullWorkspace(page);
    await open();
    assert.equal(await page.locator('#workspace-progress').innerText(), current);
    assert.match(await page.locator('#workspace-activity').innerText(), /3 篇工作笔记.*1 项行动/);
    assert.deepEqual(calls.filter(cmd => cmd.startsWith('ai')), []);
    await capture('reminder');
    await preview();
    const first = dialog.getByRole('checkbox').first();
    await first.focus();
    await page.keyboard.press('Shift+Tab');
    assert.ok(await focused(button('发送并拟稿')), 'reverse Tab wraps to the last action');
    await page.keyboard.press('Tab');
    assert.ok(await focused(first), 'forward Tab wraps to the first source');
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'hidden'});
    assert.ok(await focused(page.locator('#progress-start')), 'Escape returns to the opener');
    assert.equal(s.service.requests.length, 0);
    assert.ok(!calls.includes('aiAnalyze'));
    const body = await preview();
    await capture('source-review');
    await page.setViewportSize({width:760, height:520});
    assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth && node.getBoundingClientRect().bottom <= innerHeight));
    assert.ok(await button('发送并拟稿').evaluate(node => node.getBoundingClientRect().bottom <= innerHeight));
    await capture('narrow');
    await page.setViewportSize({width:1180, height:840});
    await send(body);
    const editor = dialog.getByLabel('建议进展');
    await editor.focus();
    await page.keyboard.press('Shift+Tab');
    assert.ok(await focused(button('确认采用')));
    await page.keyboard.press('Tab');
    assert.ok(await focused(editor));
    await editor.fill('尚未采用的修改');
    assert.equal(await page.evaluate(() => window.hasUnsavedChanges()), true);
    await editor.evaluate(node => node.setSelectionRange(1, 4));
    await page.keyboard.press('Escape');
    await decision.waitFor();
    assert.equal(await decision.getByRole('button').count(), 2, 'leaving must never offer implicit adoption');
    await capture('leave-edited');
    await page.keyboard.press('Escape');
    await decision.waitFor({state:'hidden'});
    assert.deepEqual(await editor.evaluate(node => [document.activeElement === node, node.value, node.selectionStart, node.selectionEnd]),
      [true, '尚未采用的修改', 1, 4]);
    await page.evaluate(() => window.requestNativeLeave('edited'));
    await choose('继续编辑');
    assert.deepEqual(leaves, [['edited', false]]);
    await page.locator('nav [data-view="focus"]').evaluate(node => node.click());
    await choose('继续编辑');
    assert.equal(await editor.inputValue(), '尚未采用的修改');
    await button('拒绝草稿').click();
    await choose('放弃更改并离开');
    assert.ok(await focused(page.locator('#progress-start')));
    assert.equal(await page.evaluate(() => window.hasUnsavedChanges()), false);
    assert.deepEqual(await s.repository.history(s.record.entityId), [s.record]);
    await send(await preview());
    await dialog.getByLabel('建议进展').fill(approved);
    await capture('proposal');
    writeGate = {started:Promise.withResolvers(), release:Promise.withResolvers()};
    await button('确认采用').click();
    try {
      await writeGate.started.promise;
      await page.evaluate(() => window.requestNativeLeave('saving'));
      assert.equal(await page.evaluate(() => window.hasUnsavedChanges()), true);
      assert.ok(await page.evaluate(async () => (await import('/presentation.js')).taskLeavePending()));
      assert.deepEqual(leaves, [['edited', false]], 'native leave waits for the immutable write');
    } finally { writeGate.release.resolve(); }
    await dialog.waitFor({state:'hidden'});
    await page.locator('#workspace-progress').filter({hasText:approved}).waitFor();
    await page.waitForFunction(async () => !(await import('/presentation.js')).taskLeavePending());
    assert.deepEqual(leaves, [['edited', false], ['saving', true]]);
    assert.ok(await focused(page.locator('#progress-start')));
    await page.reload();
    await open();
    assert.equal(await page.locator('#workspace-progress').innerText(), approved);
    assert.equal(await page.locator('#workspace-activity').isVisible(), false);
    assert.equal((await s.repository.history(s.record.entityId)).length, 2);
    assert.equal(s.service.requests.length, 2);
    assert.deepEqual(errors, []);
    await capture('readback');
    console.log('PASS: preview/cancel 0 requests, exact reviewed payload twice, rejected then edited and approved, reload 2 revisions');
  } catch (error) {
    await capture('failure');
    console.error(errors, calls.slice(-18), (await page.locator('body').innerText()).slice(-900));
    throw error;
  }
} finally { await browser.close(); await s.close(); }
